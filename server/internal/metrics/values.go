package metrics

import (
	"context"
	"errors"
	"fmt"
	"math"
	"math/big"
	"slices"
	"time"

	"app.local/server/internal/metrics/reader"
	"github.com/jackc/pgx/v5"
)

// How values are shown (ADR 0036):
//
//   - One value per metric, source and period is stored; the value shown
//     for a period follows the metric's conflict rule: the preferred
//     source's when it has one, else the latest read or typed.
//   - Sources disagreeing by more than the metric's conflict threshold
//     ((max - min) / the larger absolute value) make the period a conflict
//     (metrics.conflicts), kept in step with every write.
//   - A view period coarser than the metric's rolls its values up by the
//     metric's aggregate (sum, or the last); a finer one shows the metric's
//     own period.
//   - The change from the period before and from a year before is a
//     percentage, or "new" when the earlier value is 0; the year to date
//     sums (or takes the last of) the periods from January 1.
//   - A period still running compares like for like: the period before and
//     the one a year before count only up to the same day offset as the
//     latest value of this one (1–2 December against 1–2 November), so a
//     summed metric sums the same days and a last-value one takes its value
//     at that day. A metric whose own period is not finer than the period
//     shown has no such base while it runs: no change then.

var periodRank = map[string]int{"day": 0, "point": 0, "week": 1, "month": 2, "quarter": 3}

// viewPeriods are the periods an overview is asked by.
var viewPeriods = []string{"day", "week", "month", "quarter"}

func dateIn(t time.Time) (int, int, int) {
	l := t.In(saigon)
	return l.Year(), int(l.Month()), l.Day()
}

// bucketStart is the start of the period of kind period holding t, at
// midnight in Asia/Saigon.
func bucketStart(t time.Time, period string) time.Time {
	y, m, d := dateIn(t)
	y, m, d = reader.Align(y, m, d, period)
	return time.Date(y, time.Month(m), d, 0, 0, 0, 0, saigon)
}

func bucketNext(start time.Time, period string) time.Time {
	switch period {
	case "week":
		return start.AddDate(0, 0, 7)
	case "month":
		return start.AddDate(0, 1, 0)
	case "quarter":
		return start.AddDate(0, 3, 0)
	default:
		return start.AddDate(0, 0, 1)
	}
}

// pointRow is a stored value.
type pointRow struct {
	id, metricID, sourceID, rawItemID int64
	start, readAt                     time.Time
	value                             *big.Rat
	text                              string
	manual, originDeleted             bool
}

const pointColumns = `p.id, p.metric_id, p.source_id, coalesce(p.raw_item_id, 0), p.period_start, p.read_at, p.value::text, p.manual,
	coalesce((SELECT r.origin_deleted_at IS NOT NULL FROM metrics.raw_items r WHERE r.id = p.raw_item_id), false)`

func scanPoint(r pgx.CollectableRow) (pointRow, error) {
	var p pointRow
	if err := r.Scan(&p.id, &p.metricID, &p.sourceID, &p.rawItemID, &p.start, &p.readAt, &p.text, &p.manual, &p.originDeleted); err != nil {
		return p, err
	}
	p.value = mustRat(p.text)
	p.text = formatRat(p.value)
	return p, nil
}

// shown picks the value shown among the values of one period.
func shown(m Metric, pts []pointRow) pointRow {
	if m.ConflictRule == "prefer_source" {
		for _, p := range pts {
			if p.sourceID == m.PreferredSourceID {
				return p
			}
		}
	}
	best := pts[0]
	for _, p := range pts[1:] {
		if p.readAt.After(best.readAt) || p.readAt.Equal(best.readAt) && p.id > best.id {
			best = p
		}
	}
	return best
}

// shownByPeriod groups the values of one metric by period and picks the
// shown one of each, oldest period first.
func shownByPeriod(m Metric, pts []pointRow) []pointRow {
	by := map[time.Time][]pointRow{}
	var starts []time.Time
	for _, p := range pts {
		k := p.start.UTC()
		if _, ok := by[k]; !ok {
			starts = append(starts, k)
		}
		by[k] = append(by[k], p)
	}
	slices.SortFunc(starts, func(a, b time.Time) int { return a.Compare(b) })
	out := make([]pointRow, 0, len(starts))
	for _, k := range starts {
		out = append(out, shown(m, by[k]))
	}
	return out
}

// rollUp aggregates the values with a start in [from, to): their sum, or
// the last; nil when none.
func rollUp(aggregate string, pts []pointRow, from, to time.Time) *big.Rat {
	var out *big.Rat
	var last time.Time
	for _, p := range pts {
		if p.start.Before(from) || !p.start.Before(to) {
			continue
		}
		switch {
		case aggregate == "last":
			if out == nil || !p.start.Before(last) {
				out, last = new(big.Rat).Set(p.value), p.start
			}
		case out == nil:
			out = new(big.Rat).Set(p.value)
		default:
			out.Add(out, p.value)
		}
	}
	return out
}

// ownPeriod is the period a metric's values are counted in (a point by
// its day).
func ownPeriod(m Metric) string {
	if m.Period == "point" {
		return "day"
	}
	return m.Period
}

// daysToDate is how many days of the running period [start, end) of kind
// period hold values: up to the end of the metric's own period holding its
// latest value there (0 when there is none). ok is false when the metric's
// own period is not finer than period: a running period then has no
// like-for-like base.
func daysToDate(m Metric, period string, start, end time.Time, pts []pointRow) (int, bool) {
	own := ownPeriod(m)
	if periodRank[own] >= periodRank[period] {
		return 0, false
	}
	var latest *time.Time
	for _, p := range pts {
		if !p.start.Before(start) && p.start.Before(end) && (latest == nil || p.start.After(*latest)) {
			latest = &p.start
		}
	}
	if latest == nil {
		return 0, true
	}
	until := earlier(bucketNext(bucketStart(*latest, own), own), end)
	return int(math.Round(until.Sub(start).Hours() / 24)), true
}

func earlier(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

// refreshConflicts recomputes the conflicts of a metric for the periods
// starting at starts (every period when starts is nil).
func refreshConflicts(ctx context.Context, q querier, metricID int64, starts []time.Time) error {
	all := starts == nil
	if !all && len(starts) == 0 {
		return nil
	}
	if _, err := q.Exec(ctx, `DELETE FROM metrics.conflicts WHERE metric_id = $1 AND ($2 OR period_start = ANY($3))`, metricID, all, starts); err != nil {
		return fmt.Errorf("metrics: clear conflicts: %w", err)
	}
	if _, err := q.Exec(ctx, `
		INSERT INTO metrics.conflicts (metric_id, period_start, spread, source_ids)
		SELECT p.metric_id, p.period_start,
			(max(p.value) - min(p.value)) / greatest(abs(max(p.value)), abs(min(p.value))) * 100,
			array_agg(DISTINCT p.source_id ORDER BY p.source_id)
		FROM metrics.points p JOIN metrics.metrics m ON m.id = p.metric_id
		WHERE p.metric_id = $1 AND ($2 OR p.period_start = ANY($3))
		GROUP BY p.metric_id, p.period_start, m.conflict_threshold
		HAVING count(DISTINCT p.source_id) > 1 AND greatest(abs(max(p.value)), abs(min(p.value))) > 0
			AND (max(p.value) - min(p.value)) / greatest(abs(max(p.value)), abs(min(p.value))) * 100 > m.conflict_threshold`,
		metricID, all, starts); err != nil {
		return fmt.Errorf("metrics: find conflicts: %w", err)
	}
	return nil
}

// SourceValue is one source's value of a metric over the view period.
type SourceValue struct {
	SourceID int64
	Value    string
}

// OverviewRow is one metric over the view period.
type OverviewRow struct {
	Metric Metric
	// Period is the period shown: the view period, or the metric's own
	// when it is coarser.
	Period string
	// Start is where that period starts; Value "" when it holds none.
	Start time.Time
	Value string
	// Previous is against the period before, YearAgo against the same
	// period a year before.
	Previous, YearAgo Change
	// YearToDate rolls up the periods from January 1 to the end of this one.
	YearToDate string
	// TargetPercent is the value against the target (nil when there is no
	// target, or the view rolls a summed metric up past its own period).
	TargetPercent *float64
	// Conflict: sources disagree on a period inside this one.
	Conflict bool
	Sources  []SourceValue
}

// Overview is a board over one view period.
type Overview struct {
	Rows   []OverviewRow
	Alerts []Alert
}

// GetOverview shows the metrics of a board of the owner over the view
// period (day, week, month or quarter) holding the day at (zero: today).
func (s *Service) GetOverview(ctx context.Context, owner, boardID int64, view string, at time.Time) (Overview, error) {
	if !slices.Contains(viewPeriods, view) {
		return Overview{}, invalid("unknown view period")
	}
	if at.IsZero() {
		at = s.now()
	}
	var out Overview
	err := s.inBoard(ctx, owner, boardID, false, func(tx pgx.Tx) error {
		list, err := boardMetrics(ctx, tx, boardID)
		if err != nil {
			return err
		}
		for _, m := range list {
			row, err := overviewRow(ctx, tx, m, view, at, s.now())
			if err != nil {
				return err
			}
			out.Rows = append(out.Rows, row)
		}
		out.Alerts, err = boardAlerts(ctx, tx, boardID, false)
		return err
	})
	return out, err
}

func overviewRow(ctx context.Context, q querier, m Metric, view string, at, now time.Time) (OverviewRow, error) {
	period := view
	if periodRank[m.Period] > periodRank[view] {
		period = m.Period
	}
	start := bucketStart(at, period)
	end := bucketNext(start, period)
	prevStart := bucketStart(start.Add(-time.Hour), period)
	yearStart := bucketStart(start.AddDate(-1, 0, 0), period)
	yearEnd := bucketNext(yearStart, period)
	jan1 := time.Date(start.In(saigon).Year(), 1, 1, 0, 0, 0, 0, saigon)
	rows, err := q.Query(ctx, `SELECT `+pointColumns+` FROM metrics.points p WHERE p.metric_id = $1 AND p.period_start >= $2 AND p.period_start < $3`,
		m.ID, yearStart, end)
	if err != nil {
		return OverviewRow{}, fmt.Errorf("metrics: load values: %w", err)
	}
	pts, err := pgx.CollectRows(rows, scanPoint)
	if err != nil {
		return OverviewRow{}, fmt.Errorf("metrics: load values: %w", err)
	}
	shownPts := shownByPeriod(m, pts)
	row := OverviewRow{Metric: m, Period: period, Start: start}
	cur := rollUp(m.Aggregate, shownPts, start, end)
	if cur != nil {
		row.Value = formatRat(cur)
	}
	prevEnd, yearCut, comparable := start, yearEnd, true
	if now.Before(end) {
		var days int
		if days, comparable = daysToDate(m, period, start, end, shownPts); comparable {
			prevEnd = earlier(prevStart.AddDate(0, 0, days), start)
			yearCut = earlier(yearStart.AddDate(0, 0, days), yearEnd)
		}
	}
	if comparable {
		row.Previous = changeOf(cur, rollUp(m.Aggregate, shownPts, prevStart, prevEnd))
		row.YearAgo = changeOf(cur, rollUp(m.Aggregate, shownPts, yearStart, yearCut))
	}
	if ytd := rollUp(m.Aggregate, shownPts, jan1, end); ytd != nil {
		row.YearToDate = formatRat(ytd)
	}
	if target, ok := parseDecimal(m.Target); ok && m.Target != "" && target.Sign() != 0 && cur != nil &&
		(period == m.Period || m.Aggregate == "last") {
		f, _ := new(big.Rat).Quo(cur, target).Float64()
		pct := f * 100
		row.TargetPercent = &pct
	}
	bySource := map[int64][]pointRow{}
	var sources []int64
	for _, p := range pts {
		if _, ok := bySource[p.sourceID]; !ok {
			sources = append(sources, p.sourceID)
		}
		bySource[p.sourceID] = append(bySource[p.sourceID], p)
	}
	slices.Sort(sources)
	for _, id := range sources {
		if v := rollUp(m.Aggregate, bySource[id], start, end); v != nil {
			row.Sources = append(row.Sources, SourceValue{SourceID: id, Value: formatRat(v)})
		}
	}
	if err := q.QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM metrics.conflicts WHERE metric_id = $1 AND period_start >= $2 AND period_start < $3)`,
		m.ID, start, end).Scan(&row.Conflict); err != nil {
		return OverviewRow{}, fmt.Errorf("metrics: load conflicts: %w", err)
	}
	return row, nil
}

// Point is a stored value as the owner lists it.
type Point struct {
	ID, MetricID, SourceID, RawItemID int64
	PeriodStart, ReadAt               time.Time
	Value                             string
	Manual, OriginDeleted, Conflict   bool
	// ChatID and Seq name the message the value was read from (0 when typed).
	ChatID, Seq int64
}

// PointFilter narrows ListPoints: a metric and a source (0: any), periods
// starting in [From, To) (zero: unbounded), conflicts only.
type PointFilter struct {
	BoardID, MetricID, SourceID int64
	From, To                    time.Time
	ConflictsOnly               bool
	// ManualOnly: values typed by hand only.
	ManualOnly bool
	Limit      int
	BeforeID   int64
}

// Bounds of a page of values.
const (
	MaxPointsPage     = 500
	defaultPointsPage = 100
)

// ListPoints lists the values of a board of the owner, the latest period
// first; more reports a further page.
func (s *Service) ListPoints(ctx context.Context, owner int64, f PointFilter) ([]Point, bool, error) {
	if f.Limit == 0 {
		f.Limit = defaultPointsPage
	}
	if f.Limit < 1 || f.Limit > MaxPointsPage {
		return nil, false, invalid(fmt.Sprintf("list 1 to %d values", MaxPointsPage))
	}
	if f.BeforeID <= 0 {
		f.BeforeID = 1<<53 - 1
	}
	from, to := f.From, f.To
	if from.IsZero() {
		from = time.Date(1, 1, 1, 0, 0, 0, 0, time.UTC)
	}
	if to.IsZero() {
		to = time.Date(9999, 1, 1, 0, 0, 0, 0, time.UTC)
	}
	var out []Point
	err := s.inBoard(ctx, owner, f.BoardID, false, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT `+pointColumns+`, c.metric_id IS NOT NULL, coalesce(r.chat_id, 0), coalesce(r.seq, 0) FROM metrics.points p
			JOIN metrics.metrics m ON m.id = p.metric_id
			LEFT JOIN metrics.conflicts c ON c.metric_id = p.metric_id AND c.period_start = p.period_start
			LEFT JOIN metrics.raw_items r ON r.id = p.raw_item_id
			WHERE m.board_id = $1 AND ($2 = 0 OR p.metric_id = $2) AND ($3 = 0 OR p.source_id = $3)
				AND p.period_start >= $4 AND p.period_start < $5 AND (NOT $6 OR c.metric_id IS NOT NULL) AND p.id < $7
				AND (NOT $9 OR p.manual)
			ORDER BY p.period_start DESC, p.id DESC LIMIT $8`,
			f.BoardID, f.MetricID, f.SourceID, from, to, f.ConflictsOnly, f.BeforeID, f.Limit+1, f.ManualOnly)
		if err != nil {
			return fmt.Errorf("metrics: list values: %w", err)
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Point, error) {
			var p Point
			var text string
			err := r.Scan(&p.ID, &p.MetricID, &p.SourceID, &p.RawItemID, &p.PeriodStart, &p.ReadAt, &text, &p.Manual, &p.OriginDeleted, &p.Conflict,
				&p.ChatID, &p.Seq)
			p.Value = formatRat(mustRat(text))
			return p, err
		})
		if err != nil {
			return fmt.Errorf("metrics: list values: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, false, err
	}
	more := len(out) > f.Limit
	if more {
		out = out[:f.Limit]
	}
	return out, more, nil
}

// SetPoint types a value by hand for a metric, a source of its board and
// the metric period holding day (the day itself for a point metric). A
// value typed by hand is never overwritten by a source; changing a stored
// value records the change in point_edits with the owner as editor.
func (s *Service) SetPoint(ctx context.Context, owner, metricID, sourceID int64, day time.Time, value string) (Point, error) {
	if err := s.check(owner); err != nil {
		return Point{}, err
	}
	v, ok := parseDecimal(value)
	if !ok {
		return Point{}, invalid("the value must be a decimal")
	}
	value = formatRat(v)
	var out Point
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		m, err := ownedMetric(ctx, tx, owner, metricID, false)
		if err != nil {
			return err
		}
		if err := boardSource(ctx, tx, m.BoardID, sourceID); err != nil {
			return err
		}
		period := m.Period
		if period == "point" {
			period = "day"
		}
		start := bucketStart(time.Date(day.Year(), day.Month(), day.Day(), 12, 0, 0, 0, saigon), period)
		var id int64
		var old string
		if err := clearFilled(ctx, tx, metricID, sourceID, start); err != nil {
			return err
		}
		err = tx.QueryRow(ctx, `
			SELECT id, value::text FROM metrics.points WHERE metric_id = $1 AND source_id = $2 AND period_start = $3 FOR UPDATE`,
			metricID, sourceID, start).Scan(&id, &old)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			if err := tx.QueryRow(ctx, `
				INSERT INTO metrics.points (metric_id, source_id, period_start, value, manual) VALUES ($1, $2, $3, $4::text::numeric, true)
				RETURNING id`, metricID, sourceID, start, value).Scan(&id); err != nil {
				return fmt.Errorf("metrics: type value: %w", err)
			}
		case err != nil:
			return fmt.Errorf("metrics: load value: %w", err)
		default:
			if _, err := tx.Exec(ctx, `
				UPDATE metrics.points SET value = $2::text::numeric, manual = true, read_at = now() WHERE id = $1`, id, value); err != nil {
				return fmt.Errorf("metrics: type value: %w", err)
			}
			if mustRat(old).Cmp(v) != 0 {
				if _, err := tx.Exec(ctx, `
					INSERT INTO metrics.point_edits (point_id, old_value, new_value, edited_by) VALUES ($1, $2::text::numeric, $3::text::numeric, $4)`,
					id, old, value, owner); err != nil {
					return fmt.Errorf("metrics: record edit: %w", err)
				}
			}
		}
		if err := logValue(ctx, tx, owner, sourceID, metricID, start, value); err != nil {
			return err
		}
		if err := refreshConflicts(ctx, tx, metricID, []time.Time{start}); err != nil {
			return err
		}
		if err := refreshFills(ctx, tx, metricID); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `
			SELECT `+pointColumns+`, EXISTS (SELECT 1 FROM metrics.conflicts c WHERE c.metric_id = p.metric_id AND c.period_start = p.period_start),
				coalesce(r.chat_id, 0), coalesce(r.seq, 0)
			FROM metrics.points p LEFT JOIN metrics.raw_items r ON r.id = p.raw_item_id WHERE p.id = $1`, id)
		if err != nil {
			return fmt.Errorf("metrics: load value: %w", err)
		}
		out, err = pgx.CollectExactlyOneRow(rows, func(r pgx.CollectableRow) (Point, error) {
			var p Point
			var text string
			err := r.Scan(&p.ID, &p.MetricID, &p.SourceID, &p.RawItemID, &p.PeriodStart, &p.ReadAt, &text, &p.Manual, &p.OriginDeleted, &p.Conflict,
				&p.ChatID, &p.Seq)
			p.Value = formatRat(mustRat(text))
			return p, err
		})
		if err != nil {
			return fmt.Errorf("metrics: load value: %w", err)
		}
		return nil
	})
	return out, err
}

// PointEdit is one change of a stored value: by the owner (ByUser) or by
// a source reading an edited message again (BySource).
type PointEdit struct {
	OldValue, NewValue string
	At                 time.Time
	ByUser, BySource   int64
}

// ListPointEdits returns the changes of a value of the owner, the latest
// first.
func (s *Service) ListPointEdits(ctx context.Context, owner, pointID int64) ([]PointEdit, error) {
	if err := s.check(owner); err != nil {
		return nil, err
	}
	var out []PointEdit
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var ok bool
		if err := tx.QueryRow(ctx, `
			SELECT EXISTS (SELECT 1 FROM metrics.points p JOIN metrics.metrics m ON m.id = p.metric_id
				JOIN metrics.boards b ON b.id = m.board_id WHERE p.id = $1 AND b.owner_id = $2)`, pointID, owner).Scan(&ok); err != nil {
			return fmt.Errorf("metrics: load value: %w", err)
		}
		if !ok {
			return ErrNotFound
		}
		rows, err := tx.Query(ctx, `
			SELECT old_value::text, new_value::text, edited_at, coalesce(edited_by, 0), coalesce(edited_by_source, 0)
			FROM metrics.point_edits WHERE point_id = $1 ORDER BY edited_at DESC, id DESC`, pointID)
		if err != nil {
			return fmt.Errorf("metrics: list edits: %w", err)
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (PointEdit, error) {
			var e PointEdit
			err := r.Scan(&e.OldValue, &e.NewValue, &e.At, &e.ByUser, &e.BySource)
			e.OldValue, e.NewValue = formatRat(mustRat(e.OldValue)), formatRat(mustRat(e.NewValue))
			return e, err
		})
		if err != nil {
			return fmt.Errorf("metrics: list edits: %w", err)
		}
		return nil
	})
	return out, err
}
