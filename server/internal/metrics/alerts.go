package metrics

import (
	"context"
	"errors"
	"fmt"
	"math"
	"math/big"
	"time"

	"app.local/server/internal/push"
	"github.com/jackc/pgx/v5"
)

// Alerts of a board (ADR 0036), one row each in metrics.alerts, opened
// when their reason appears and closed when it is gone:
//
//   - silence: a source (not paused) has had no item for longer than its
//     silence_after, or, when that is unset, twice its cadence: the median
//     gap between its latest items read into values (status read), where
//     items less than silenceBatch apart count as one batch (a bot posting
//     several reports at once), and never less than silenceFloor. Items it
//     did not read (ignored, unmatched, duplicates) never set the cadence;
//     a source needs minSilenceItems read items and one gap between
//     batches to have one, else it never goes silent.
//   - swing: the latest period of a metric moved from the period before by
//     its swing_threshold percent or more (a previous 0 is "new", never a
//     swing; point metrics have no periods to compare). A latest period
//     still running has no like-for-like base (its value is to date, the
//     one before is whole), so it never swings until it is over.
//   - template_error: the latest templateErrorRun items of a source that a
//     template recognised were all unmatched (or read in a unit that does
//     not convert).
//
// A new alert is pushed once to the owner's devices, naming its kind only,
// unless the board's settings turn alert pushes off.

const (
	minSilenceItems  = 3
	silenceSample    = 200
	silenceBatch     = time.Hour
	silenceFloor     = 3 * time.Hour
	templateErrorRun = 2
)

// Alert kinds.
const (
	AlertSilence       = "silence"
	AlertSwing         = "swing"
	AlertTemplateError = "template_error"
)

// Alert is an alert of a board.
type Alert struct {
	ID       int64
	BoardID  int64
	Kind     string
	SourceID int64
	MetricID int64
	// PeriodStart is the period a swing is about (nil otherwise).
	PeriodStart *time.Time
	OpenedAt    time.Time
	ClosedAt    *time.Time
}

// AlertNotifier pushes a new alert to its owner (push.Service).
type AlertNotifier interface {
	NotifyMetricAlert(ctx context.Context, userID int64, n push.MetricAlertNotice) (int, error)
}

// SetAlertNotifier connects the pushes of new alerts; call it before
// RunSources.
func (s *Service) SetAlertNotifier(n AlertNotifier) {
	s.notifier = n
}

func boardAlerts(ctx context.Context, q querier, boardID int64, closed bool) ([]Alert, error) {
	rows, err := q.Query(ctx, `
		SELECT id, board_id, kind, coalesce(source_id, 0), coalesce(metric_id, 0), period_start, opened_at, closed_at
		FROM metrics.alerts WHERE board_id = $1 AND ($2 OR closed_at IS NULL) ORDER BY opened_at DESC, id DESC LIMIT 200`, boardID, closed)
	if err != nil {
		return nil, fmt.Errorf("metrics: list alerts: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Alert, error) {
		var a Alert
		err := r.Scan(&a.ID, &a.BoardID, &a.Kind, &a.SourceID, &a.MetricID, &a.PeriodStart, &a.OpenedAt, &a.ClosedAt)
		return a, err
	})
	if err != nil {
		return nil, fmt.Errorf("metrics: list alerts: %w", err)
	}
	return list, nil
}

// ListAlerts returns the alerts of a board of the owner, the latest first:
// the open ones, and the closed ones too with closed.
func (s *Service) ListAlerts(ctx context.Context, owner, boardID int64, closed bool) ([]Alert, error) {
	var out []Alert
	err := s.inBoard(ctx, owner, boardID, false, func(tx pgx.Tx) error {
		var err error
		out, err = boardAlerts(ctx, tx, boardID, closed)
		return err
	})
	return out, err
}

// alertKey names the reason of an alert; period is the swing's period in
// Unix microseconds (0 otherwise).
type alertKey struct {
	kind               string
	sourceID, metricID int64
	period             int64
}

// CheckAlerts opens and closes the alerts of a board and pushes the new
// ones.
func (s *Service) CheckAlerts(ctx context.Context, boardID int64) error {
	var owner int64
	var settings BoardSettings
	var opened []alertKey
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('metrics:alerts:' || $1::bigint::text, 0))`, boardID); err != nil {
			return fmt.Errorf("metrics: lock alerts: %w", err)
		}
		var raw []byte
		var paused bool
		// The board before its sources, as every writer does (SetBinding
		// holds it for update, then asks a source to read again).
		err := tx.QueryRow(ctx, `SELECT owner_id, settings, paused FROM metrics.boards WHERE id = $1 FOR KEY SHARE`, boardID).Scan(&owner, &raw, &paused)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("metrics: load board: %w", err)
		}
		settings = decodeBoardSettings(raw)
		want := map[alertKey]bool{}
		if !paused {
			if err := s.silenceAlerts(ctx, tx, boardID, settings.SilenceAlerts, want); err != nil {
				return err
			}
			if err := swingAlerts(ctx, tx, boardID, s.now(), want); err != nil {
				return err
			}
			if err := templateAlerts(ctx, tx, boardID, want); err != nil {
				return err
			}
		}
		open, err := boardAlerts(ctx, tx, boardID, false)
		if err != nil {
			return err
		}
		for _, a := range open {
			k := alertKey{kind: a.Kind, sourceID: a.SourceID, metricID: a.MetricID}
			if a.PeriodStart != nil {
				k.period = a.PeriodStart.UnixMicro()
			}
			if want[k] {
				delete(want, k)
				continue
			}
			if _, err := tx.Exec(ctx, `UPDATE metrics.alerts SET closed_at = now() WHERE id = $1`, a.ID); err != nil {
				return fmt.Errorf("metrics: close alert: %w", err)
			}
		}
		for k := range want {
			var period *time.Time
			if k.period != 0 {
				t := time.UnixMicro(k.period)
				period = &t
			}
			if _, err := tx.Exec(ctx, `
				INSERT INTO metrics.alerts (board_id, kind, source_id, metric_id, period_start) VALUES ($1, $2, nullif($3, 0), nullif($4, 0), $5)`,
				boardID, k.kind, k.sourceID, k.metricID, period); err != nil {
				return fmt.Errorf("metrics: open alert: %w", err)
			}
			opened = append(opened, k)
		}
		return nil
	})
	if err != nil || len(opened) == 0 || !settings.AlertPush || s.notifier == nil {
		return err
	}
	var errs []error
	for _, k := range opened {
		if _, err := s.notifier.NotifyMetricAlert(ctx, owner, push.MetricAlertNotice{BoardID: boardID, Kind: k.kind, At: s.now()}); err != nil {
			errs = append(errs, err)
			continue
		}
		if _, err := s.pool.Exec(ctx, `
			UPDATE metrics.alerts SET pushed_at = now()
			WHERE board_id = $1 AND kind = $2 AND coalesce(source_id, 0) = $3 AND coalesce(metric_id, 0) = $4 AND closed_at IS NULL`,
			boardID, k.kind, k.sourceID, k.metricID); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// silenceAlerts adds the silent sources of a board (unless the owner
// turned silence alerts off) and keeps their status (ok or silent) in step;
// a source in error keeps its error.
func (s *Service) silenceAlerts(ctx context.Context, tx pgx.Tx, boardID int64, alert bool, want map[alertKey]bool) error {
	rows, err := tx.Query(ctx, `
		SELECT s.id, s.status, s.last_item_at, coalesce(extract(epoch FROM s.silence_after), 0)::float8,
			coalesce((SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY g.gap) FROM (
				SELECT extract(epoch FROM r.received_at - lag(r.received_at) OVER (ORDER BY r.received_at))::float8 AS gap
				FROM (SELECT received_at FROM metrics.raw_items WHERE source_id = s.id AND status = 'read'
					ORDER BY received_at DESC LIMIT $2) r) g WHERE g.gap >= $3), 0)::float8,
			(SELECT count(*) FROM (SELECT 1 FROM metrics.raw_items WHERE source_id = s.id AND status = 'read' LIMIT $4) n)
		FROM metrics.sources s WHERE s.board_id = $1 AND NOT s.paused ORDER BY s.id`,
		boardID, silenceSample, silenceBatch.Seconds(), minSilenceItems)
	if err != nil {
		return fmt.Errorf("metrics: silence: %w", err)
	}
	type src struct {
		id            int64
		status        string
		last          *time.Time
		after, median float64
		items         int64
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (src, error) {
		var v src
		err := r.Scan(&v.id, &v.status, &v.last, &v.after, &v.median, &v.items)
		return v, err
	})
	if err != nil {
		return fmt.Errorf("metrics: silence: %w", err)
	}
	now := s.now()
	for _, v := range list {
		limit := v.after
		if limit <= 0 && v.items >= minSilenceItems && v.median > 0 {
			limit = max(2*v.median, silenceFloor.Seconds())
		}
		silent := v.last != nil && limit > 0 && now.Sub(*v.last).Seconds() > limit
		if silent && alert {
			want[alertKey{kind: AlertSilence, sourceID: v.id}] = true
		}
		next := v.status
		switch {
		case silent && v.status == "ok":
			next = "silent"
		case !silent && v.status == "silent":
			next = "ok"
		}
		if next != v.status {
			if _, err := tx.Exec(ctx, `UPDATE metrics.sources SET status = $2 WHERE id = $1`, v.id, next); err != nil {
				return fmt.Errorf("metrics: source status: %w", err)
			}
		}
	}
	return nil
}

// swingAlerts adds the metrics of a board whose latest period moved past
// their swing threshold.
func swingAlerts(ctx context.Context, tx pgx.Tx, boardID int64, now time.Time, want map[alertKey]bool) error {
	list, err := boardMetrics(ctx, tx, boardID)
	if err != nil {
		return err
	}
	for _, m := range list {
		if m.Period == "point" {
			continue
		}
		var latest *time.Time
		if err := tx.QueryRow(ctx, `SELECT max(period_start) FROM metrics.points WHERE metric_id = $1`, m.ID).Scan(&latest); err != nil {
			return fmt.Errorf("metrics: latest period: %w", err)
		}
		if latest == nil || now.Before(bucketNext(bucketStart(*latest, m.Period), m.Period)) {
			continue
		}
		prev := bucketStart(latest.Add(-time.Hour), m.Period)
		rows, err := tx.Query(ctx, `SELECT `+pointColumns+` FROM metrics.points p WHERE p.metric_id = $1 AND p.period_start = ANY($2)`,
			m.ID, []time.Time{*latest, prev})
		if err != nil {
			return fmt.Errorf("metrics: load values: %w", err)
		}
		pts, err := pgx.CollectRows(rows, scanPoint)
		if err != nil {
			return fmt.Errorf("metrics: load values: %w", err)
		}
		var cur, before *big.Rat
		for _, p := range shownByPeriod(m, pts) {
			if p.start.Equal(*latest) {
				cur = p.value
			} else {
				before = p.value
			}
		}
		c := changeOf(cur, before)
		threshold, _ := mustRat(m.SwingThreshold).Float64()
		if c.Available && !c.New && math.Abs(c.Percent) >= threshold {
			want[alertKey{kind: AlertSwing, metricID: m.ID, period: latest.UnixMicro()}] = true
		}
	}
	return nil
}

// templateAlerts adds the sources of a board whose latest recognised
// items all failed to read.
func templateAlerts(ctx context.Context, tx pgx.Tx, boardID int64, want map[alertKey]bool) error {
	rows, err := tx.Query(ctx, `
		SELECT s.id FROM metrics.sources s
		WHERE s.board_id = $1 AND NOT s.paused AND EXISTS (SELECT 1 FROM metrics.templates t WHERE t.source_id = s.id)
			AND (SELECT count(*) FILTER (WHERE r.status = 'unmatched' OR r.error = 'unit_mismatch') = $2 AND count(*) = $2
				FROM (SELECT status, error FROM metrics.raw_items WHERE source_id = s.id AND status IN ('read', 'unmatched')
					ORDER BY received_at DESC, id DESC LIMIT $2) r)`, boardID, templateErrorRun)
	if err != nil {
		return fmt.Errorf("metrics: template errors: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return fmt.Errorf("metrics: template errors: %w", err)
	}
	for _, id := range ids {
		want[alertKey{kind: AlertTemplateError, sourceID: id}] = true
	}
	return nil
}

// checkBoards runs CheckAlerts on boards (every board of an allowed owner
// when ids is nil).
func (s *Service) checkBoards(ctx context.Context, ids []int64) error {
	rows, err := s.pool.Query(ctx, `SELECT id, owner_id FROM metrics.boards WHERE $1 OR id = ANY($2) ORDER BY id`, ids == nil, ids)
	if err != nil {
		return fmt.Errorf("metrics: boards to check: %w", err)
	}
	type board struct{ id, owner int64 }
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (board, error) {
		var b board
		err := r.Scan(&b.id, &b.owner)
		return b, err
	})
	if err != nil {
		return fmt.Errorf("metrics: boards to check: %w", err)
	}
	var errs []error
	for _, b := range list {
		if !s.Enabled(b.owner) {
			continue
		}
		if err := s.CheckAlerts(ctx, b.id); err != nil {
			errs = append(errs, fmt.Errorf("board %d: %w", b.id, err))
		}
	}
	return errors.Join(errs...)
}
