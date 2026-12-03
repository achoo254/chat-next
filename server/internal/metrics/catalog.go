package metrics

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"app.local/server/internal/metrics/reader"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// Bounds and defaults of the metrics catalogue.
const (
	MaxMetricsPerBoard       = 100
	maxUnitRunes             = 20
	defaultConflictThreshold = "0.5"
	defaultSwingThreshold    = "30"
)

var (
	metricPeriods  = []string{"day", "week", "month", "quarter", "point"}
	aggregates     = []string{"sum", "last"}
	conflictRules  = []string{"prefer_source", "latest"}
	thresholdLimit = map[string][2]string{"conflict": {"0", "100"}, "swing": {"0", "1000"}}
)

// Binding reads a metric from one field of a template of one source.
type Binding struct {
	SourceID   int64  `json:"source_id"`
	TemplateID int64  `json:"template_id"`
	FieldKey   string `json:"field_key"`
}

// Metric is a metric of a board with its bindings.
type Metric struct {
	ID      int64  `json:"id"`
	BoardID int64  `json:"board_id"`
	Name    string `json:"name"`
	Unit    string `json:"unit"`
	// Period: day, week, month, quarter or point.
	Period string `json:"period"`
	// Aggregate: how a day or point metric rolls up (sum or last).
	Aggregate string `json:"aggregate"`
	// ConflictRule: prefer_source or latest.
	ConflictRule      string `json:"conflict_rule"`
	PreferredSourceID int64  `json:"preferred_source_id"`
	// Target is a decimal, "" when none.
	Target string `json:"target"`
	// ConflictThreshold and SwingThreshold are percentages (decimals).
	ConflictThreshold string    `json:"conflict_threshold"`
	SwingThreshold    string    `json:"swing_threshold"`
	Pinned            bool      `json:"pinned"`
	Sort              int32     `json:"sort"`
	Bindings          []Binding `json:"bindings"`
}

// MetricInput is what the owner sets on a metric. Empty Aggregate,
// ConflictRule and thresholds take the defaults (sum, latest, 0.5, 30).
type MetricInput struct {
	Name              string `json:"name"`
	Unit              string `json:"unit"`
	Period            string `json:"period"`
	Aggregate         string `json:"aggregate"`
	ConflictRule      string `json:"conflict_rule"`
	PreferredSourceID int64  `json:"preferred_source_id"`
	Target            string `json:"target"`
	ConflictThreshold string `json:"conflict_threshold"`
	SwingThreshold    string `json:"swing_threshold"`
	Pinned            bool   `json:"pinned"`
	Sort              int32  `json:"sort"`
}

func (in MetricInput) clean() (MetricInput, error) {
	name, err := cleanName(in.Name)
	if err != nil {
		return MetricInput{}, err
	}
	in.Name = name
	in.Unit = strings.TrimSpace(in.Unit)
	if utf8.RuneCountInString(in.Unit) > maxUnitRunes || strings.ContainsFunc(in.Unit, func(r rune) bool { return r < ' ' }) {
		return MetricInput{}, invalid(fmt.Sprintf("the unit must be at most %d characters", maxUnitRunes))
	}
	if !slices.Contains(metricPeriods, in.Period) {
		return MetricInput{}, invalid("unknown period")
	}
	if in.Aggregate == "" {
		in.Aggregate = "sum"
	}
	if !slices.Contains(aggregates, in.Aggregate) {
		return MetricInput{}, invalid("unknown aggregate")
	}
	if in.ConflictRule == "" {
		in.ConflictRule = "latest"
	}
	if !slices.Contains(conflictRules, in.ConflictRule) {
		return MetricInput{}, invalid("unknown conflict rule")
	}
	if in.ConflictRule == "prefer_source" && in.PreferredSourceID <= 0 {
		return MetricInput{}, invalid("prefer_source needs a source")
	}
	if in.ConflictRule == "latest" {
		in.PreferredSourceID = 0
	}
	if in.Target != "" {
		r, ok := parseDecimal(in.Target)
		if !ok {
			return MetricInput{}, invalid("the target must be a decimal")
		}
		in.Target = formatRat(r)
	}
	for _, t := range []struct {
		value *string
		def   string
		kind  string
	}{{&in.ConflictThreshold, defaultConflictThreshold, "conflict"}, {&in.SwingThreshold, defaultSwingThreshold, "swing"}} {
		if *t.value == "" {
			*t.value = t.def
		}
		r, ok := parseDecimal(*t.value)
		limit := thresholdLimit[t.kind]
		if !ok || r.Sign() < 0 || r.Cmp(mustRat(limit[1])) > 0 || t.kind == "swing" && r.Sign() == 0 {
			return MetricInput{}, invalid(fmt.Sprintf("the %s threshold must be a percentage up to %s", t.kind, limit[1]))
		}
		*t.value = formatRat(r)
	}
	return in, nil
}

const metricColumns = `m.id, m.board_id, m.name, m.unit, m.period, m.aggregate, m.conflict_rule, coalesce(m.preferred_source_id, 0),
	coalesce(m.target::text, ''), m.conflict_threshold::text, m.swing_threshold::text, m.pinned, m.sort`

func scanMetric(row pgx.Row) (Metric, error) {
	var m Metric
	err := row.Scan(&m.ID, &m.BoardID, &m.Name, &m.Unit, &m.Period, &m.Aggregate, &m.ConflictRule, &m.PreferredSourceID,
		&m.Target, &m.ConflictThreshold, &m.SwingThreshold, &m.Pinned, &m.Sort)
	if err != nil {
		return Metric{}, err
	}
	for _, d := range []*string{&m.Target, &m.ConflictThreshold, &m.SwingThreshold} {
		if *d != "" {
			*d = formatRat(mustRat(*d))
		}
	}
	return m, nil
}

// boardMetrics loads the metrics of a board with their bindings, pinned
// first, then by sort and id.
func boardMetrics(ctx context.Context, q querier, boardID int64) ([]Metric, error) {
	rows, err := q.Query(ctx, `SELECT `+metricColumns+` FROM metrics.metrics m WHERE m.board_id = $1 ORDER BY m.pinned DESC, m.sort, m.id`, boardID)
	if err != nil {
		return nil, fmt.Errorf("metrics: list metrics: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Metric, error) { return scanMetric(r) })
	if err != nil {
		return nil, fmt.Errorf("metrics: list metrics: %w", err)
	}
	rows, err = q.Query(ctx, `
		SELECT b.metric_id, b.source_id, b.template_id, b.field_key FROM metrics.metric_bindings b
		JOIN metrics.metrics m ON m.id = b.metric_id WHERE m.board_id = $1 ORDER BY b.metric_id, b.source_id`, boardID)
	if err != nil {
		return nil, fmt.Errorf("metrics: list bindings: %w", err)
	}
	defer rows.Close()
	at := map[int64]int{}
	for i, m := range list {
		at[m.ID] = i
	}
	for rows.Next() {
		var metricID int64
		var b Binding
		if err := rows.Scan(&metricID, &b.SourceID, &b.TemplateID, &b.FieldKey); err != nil {
			return nil, fmt.Errorf("metrics: list bindings: %w", err)
		}
		if i, ok := at[metricID]; ok {
			list[i].Bindings = append(list[i].Bindings, b)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("metrics: list bindings: %w", err)
	}
	return list, nil
}

// ListMetrics returns the metrics of a board of the owner.
func (s *Service) ListMetrics(ctx context.Context, owner, boardID int64) ([]Metric, error) {
	var out []Metric
	err := s.inBoard(ctx, owner, boardID, false, func(tx pgx.Tx) error {
		var err error
		out, err = boardMetrics(ctx, tx, boardID)
		return err
	})
	return out, err
}

// ownedMetric loads a metric of owner inside q, locking its board first
// (for update when lock is set).
func ownedMetric(ctx context.Context, q querier, owner, metricID int64, lock bool) (Metric, error) {
	if metricID <= 0 {
		return Metric{}, ErrNotFound
	}
	mode := "FOR SHARE OF b"
	if lock {
		mode = "FOR UPDATE OF b"
	}
	m, err := scanMetric(q.QueryRow(ctx, `
		SELECT `+metricColumns+` FROM metrics.metrics m JOIN metrics.boards b ON b.id = m.board_id
		WHERE m.id = $1 AND b.owner_id = $2 `+mode, metricID, owner))
	if errors.Is(err, pgx.ErrNoRows) {
		return Metric{}, ErrNotFound
	}
	if err != nil {
		return Metric{}, fmt.Errorf("metrics: load metric: %w", err)
	}
	return m, nil
}

// boardSource checks that sourceID is a source of boardID.
func boardSource(ctx context.Context, q querier, boardID, sourceID int64) error {
	var ok bool
	if err := q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM metrics.sources WHERE id = $1 AND board_id = $2)`, sourceID, boardID).Scan(&ok); err != nil {
		return fmt.Errorf("metrics: load source: %w", err)
	}
	if !ok {
		return ErrNotFound
	}
	return nil
}

func nameTaken(err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return invalid("the board already has a metric of that name")
	}
	return err
}

// CreateMetric adds a metric to a board of the owner.
func (s *Service) CreateMetric(ctx context.Context, owner, boardID int64, in MetricInput, opID string) (Metric, error) {
	if err := s.check(owner); err != nil {
		return Metric{}, err
	}
	in, err := in.clean()
	if err != nil {
		return Metric{}, err
	}
	req := struct {
		Board int64       `json:"board"`
		In    MetricInput `json:"in"`
	}{boardID, in}
	var out Metric
	err = s.inBoard(ctx, owner, boardID, true, func(tx pgx.Tx) error {
		out, err = once(ctx, tx, owner, opID, "create_metric", req, func() (Metric, error) {
			var n int
			if err := tx.QueryRow(ctx, `SELECT count(*) FROM metrics.metrics WHERE board_id = $1`, boardID).Scan(&n); err != nil {
				return Metric{}, fmt.Errorf("metrics: count metrics: %w", err)
			}
			if n >= MaxMetricsPerBoard {
				return Metric{}, ErrLimit
			}
			if in.PreferredSourceID > 0 {
				if err := boardSource(ctx, tx, boardID, in.PreferredSourceID); err != nil {
					return Metric{}, err
				}
			}
			m, err := scanMetric(tx.QueryRow(ctx, `
				INSERT INTO metrics.metrics AS m (board_id, name, unit, period, aggregate, conflict_rule, preferred_source_id, target,
					conflict_threshold, swing_threshold, pinned, sort)
				VALUES ($1, $2, $3, $4, $5, $6, nullif($7, 0), nullif($8, '')::numeric, $9::text::numeric, $10::text::numeric, $11, $12)
				RETURNING `+metricColumns, boardID, in.Name, in.Unit, in.Period, in.Aggregate, in.ConflictRule, in.PreferredSourceID,
				in.Target, in.ConflictThreshold, in.SwingThreshold, in.Pinned, in.Sort))
			if err != nil {
				return Metric{}, nameTaken(fmt.Errorf("metrics: create metric: %w", err))
			}
			return m, nil
		})
		return err
	})
	return out, err
}

// UpdateMetric replaces what the owner sets on a metric. Its unit and
// period change only while it holds no value: stored values would mean
// something else.
func (s *Service) UpdateMetric(ctx context.Context, owner, metricID int64, in MetricInput) (Metric, error) {
	if err := s.check(owner); err != nil {
		return Metric{}, err
	}
	in, err := in.clean()
	if err != nil {
		return Metric{}, err
	}
	var out Metric
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		cur, err := ownedMetric(ctx, tx, owner, metricID, true)
		if err != nil {
			return err
		}
		if cur.Unit != in.Unit || cur.Period != in.Period {
			var held bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM metrics.points WHERE metric_id = $1)`, metricID).Scan(&held); err != nil {
				return fmt.Errorf("metrics: metric values: %w", err)
			}
			if held {
				return invalid("the unit and period of a metric holding values cannot change")
			}
		}
		if in.PreferredSourceID > 0 {
			if err := boardSource(ctx, tx, cur.BoardID, in.PreferredSourceID); err != nil {
				return err
			}
		}
		out, err = scanMetric(tx.QueryRow(ctx, `
			UPDATE metrics.metrics AS m SET name = $2, unit = $3, period = $4, aggregate = $5, conflict_rule = $6,
				preferred_source_id = nullif($7, 0), target = nullif($8, '')::numeric, conflict_threshold = $9::text::numeric,
				swing_threshold = $10::text::numeric, pinned = $11, sort = $12
			WHERE m.id = $1 RETURNING `+metricColumns, metricID, in.Name, in.Unit, in.Period, in.Aggregate, in.ConflictRule,
			in.PreferredSourceID, in.Target, in.ConflictThreshold, in.SwingThreshold, in.Pinned, in.Sort))
		if err != nil {
			return nameTaken(fmt.Errorf("metrics: update metric: %w", err))
		}
		if cur.ConflictThreshold != out.ConflictThreshold {
			return refreshConflicts(ctx, tx, metricID, nil)
		}
		return nil
	})
	if err != nil {
		return Metric{}, err
	}
	out.Bindings, err = s.metricBindings(ctx, metricID)
	return out, err
}

func (s *Service) metricBindings(ctx context.Context, metricID int64) ([]Binding, error) {
	rows, err := s.pool.Query(ctx, `SELECT source_id, template_id, field_key FROM metrics.metric_bindings WHERE metric_id = $1 ORDER BY source_id`, metricID)
	if err != nil {
		return nil, fmt.Errorf("metrics: list bindings: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Binding, error) {
		var b Binding
		err := r.Scan(&b.SourceID, &b.TemplateID, &b.FieldKey)
		return b, err
	})
	if err != nil {
		return nil, fmt.Errorf("metrics: list bindings: %w", err)
	}
	return list, nil
}

// DeleteMetric deletes a metric with its bindings, values, conflicts and
// alerts.
func (s *Service) DeleteMetric(ctx context.Context, owner, metricID int64) error {
	if err := s.check(owner); err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := ownedMetric(ctx, tx, owner, metricID, true); err != nil {
			return err
		}
		// Days filled from this metric, and gaps worked out from it, go with
		// it (filling stops).
		if _, err := tx.Exec(ctx, `
			DELETE FROM metrics.points p USING metrics.metrics m
			WHERE p.metric_id = m.id AND p.derived AND (m.fill_from = $1 OR m.gap_of = $1
				OR m.gap_of IN (SELECT id FROM metrics.metrics WHERE fill_from = $1))`, metricID); err != nil {
			return fmt.Errorf("metrics: drop filled days: %w", err)
		}
		if _, err := tx.Exec(ctx, `DELETE FROM metrics.metrics WHERE id = $1`, metricID); err != nil {
			return fmt.Errorf("metrics: delete metric: %w", err)
		}
		return nil
	})
}

// SetBinding binds a metric to a field of a template of a source of the
// same board (replacing that source's binding of the metric). The values
// the source gave the metric before go (values typed by hand stay), and
// the source reads its messages again.
func (s *Service) SetBinding(ctx context.Context, owner, metricID int64, b Binding) (Metric, error) {
	if err := s.check(owner); err != nil {
		return Metric{}, err
	}
	bind := func(tx pgx.Tx) error {
		m, err := ownedMetric(ctx, tx, owner, metricID, true)
		if err != nil {
			return err
		}
		if err := boardSource(ctx, tx, m.BoardID, b.SourceID); err != nil {
			return err
		}
		var spec []byte
		var kind string
		err = tx.QueryRow(ctx, `SELECT kind, spec FROM metrics.templates WHERE id = $1 AND source_id = $2`, b.TemplateID, b.SourceID).Scan(&kind, &spec)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("metrics: load template: %w", err)
		}
		tpl, err := templateFields(kind, spec)
		if err != nil {
			return fmt.Errorf("metrics: template spec: %w", err)
		}
		if !slices.ContainsFunc(tpl.Fields, func(f reader.Field) bool { return f.Key == b.FieldKey }) {
			return invalid("the template has no such field")
		}
		var same bool
		if err := tx.QueryRow(ctx, `
			SELECT EXISTS (SELECT 1 FROM metrics.metric_bindings WHERE metric_id = $1 AND source_id = $2 AND template_id = $3 AND field_key = $4)`,
			metricID, b.SourceID, b.TemplateID, b.FieldKey).Scan(&same); err != nil {
			return fmt.Errorf("metrics: load binding: %w", err)
		}
		if same {
			return nil
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO metrics.metric_bindings (metric_id, source_id, template_id, field_key) VALUES ($1, $2, $3, $4)
			ON CONFLICT (metric_id, source_id) DO UPDATE SET template_id = EXCLUDED.template_id, field_key = EXCLUDED.field_key`,
			metricID, b.SourceID, b.TemplateID, b.FieldKey); err != nil {
			return fmt.Errorf("metrics: bind: %w", err)
		}
		return dropSourceValues(ctx, tx, metricID, b.SourceID, true)
	}
	err := retryAborted(ctx, func() error { return pgx.BeginFunc(ctx, s.pool, bind) })
	if err != nil {
		return Metric{}, err
	}
	s.Kick()
	return s.metricOf(ctx, owner, metricID)
}

// DeleteBinding unbinds a metric from a source; the values that source
// gave it go (values typed by hand stay).
func (s *Service) DeleteBinding(ctx context.Context, owner, metricID, sourceID int64) (Metric, error) {
	if err := s.check(owner); err != nil {
		return Metric{}, err
	}
	unbind := func(tx pgx.Tx) error {
		if _, err := ownedMetric(ctx, tx, owner, metricID, true); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `DELETE FROM metrics.metric_bindings WHERE metric_id = $1 AND source_id = $2`, metricID, sourceID)
		if err != nil {
			return fmt.Errorf("metrics: unbind: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return dropSourceValues(ctx, tx, metricID, sourceID, false)
	}
	err := retryAborted(ctx, func() error { return pgx.BeginFunc(ctx, s.pool, unbind) })
	if err != nil {
		return Metric{}, err
	}
	return s.metricOf(ctx, owner, metricID)
}

// txAttempts bounds how often a write runs when Postgres aborts it.
const txAttempts = 3

// retryAborted runs a transaction (run) again, up to txAttempts times in
// all, when Postgres aborts it for a deadlock (40P01) or a serialization
// failure (40001). Writers take the board before a source, so neither
// should happen; this is the safety net if a lock order slips.
func retryAborted(ctx context.Context, run func() error) error {
	var err error
	for attempt := 1; ; attempt++ {
		err = run()
		var pgErr *pgconn.PgError
		if err == nil || attempt >= txAttempts || !errors.As(err, &pgErr) || pgErr.Code != "40P01" && pgErr.Code != "40001" {
			return err
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(time.Duration(attempt) * 25 * time.Millisecond):
		}
	}
}

// dropSourceValues deletes what sourceID read into metricID (not values
// typed by hand) and, with reread, asks the source to read again.
func dropSourceValues(ctx context.Context, tx pgx.Tx, metricID, sourceID int64, reread bool) error {
	rows, err := tx.Query(ctx, `
		DELETE FROM metrics.points WHERE metric_id = $1 AND source_id = $2 AND NOT manual RETURNING period_start`, metricID, sourceID)
	if err != nil {
		return fmt.Errorf("metrics: drop source values: %w", err)
	}
	starts, err := pgx.CollectRows(rows, pgx.RowTo[time.Time])
	if err != nil {
		return fmt.Errorf("metrics: drop source values: %w", err)
	}
	if err := refreshConflicts(ctx, tx, metricID, starts); err != nil {
		return err
	}
	if err := refreshFills(ctx, tx, metricID); err != nil {
		return err
	}
	if reread {
		if _, err := tx.Exec(ctx, `UPDATE metrics.sources SET reread = true WHERE id = $1`, sourceID); err != nil {
			return fmt.Errorf("metrics: ask to read again: %w", err)
		}
	}
	return nil
}

func (s *Service) metricOf(ctx context.Context, owner, metricID int64) (Metric, error) {
	m, err := ownedMetric(ctx, s.pool, owner, metricID, false)
	if err != nil {
		return Metric{}, err
	}
	m.Bindings, err = s.metricBindings(ctx, metricID)
	return m, err
}

// BoardSettings are the owner's settings of a board. Every switch is on
// unless the owner turned it off, except Paused.
type BoardSettings struct {
	// AlertPush: new alerts are pushed to the owner's devices.
	AlertPush bool
	// SilenceAlerts: a quiet source raises an alert.
	SilenceAlerts bool
	// AnalysisWeekly and AnalysisMonthly: the owner's machine writes an
	// analysis on Monday mornings and on the first of the month.
	AnalysisWeekly, AnalysisMonthly bool
	// AnalysisToChat: an analysis is also sent to the owner's saved chat.
	AnalysisToChat bool
	// Paused: no source of the board reads and no analysis runs; the data
	// stays (boards.paused).
	Paused bool
	// AnalysisRequestedAt is when the owner last asked for an analysis now
	// (RequestAnalysis); nil when never. Read only.
	AnalysisRequestedAt *time.Time
}

type boardSettingsJSON struct {
	AlertPush           *bool      `json:"alert_push,omitempty"`
	SilenceAlerts       *bool      `json:"silence_alerts,omitempty"`
	AnalysisWeekly      *bool      `json:"analysis_weekly,omitempty"`
	AnalysisMonthly     *bool      `json:"analysis_monthly,omitempty"`
	AnalysisToChat      *bool      `json:"analysis_to_chat,omitempty"`
	AnalysisRequestedAt *time.Time `json:"analysis_requested_at,omitempty"`
}

func decodeBoardSettings(raw []byte) BoardSettings {
	var j boardSettingsJSON
	_ = json.Unmarshal(raw, &j) // a settings object the server wrote; anything unreadable reads as the defaults
	on := func(b *bool) bool { return b == nil || *b }
	return BoardSettings{
		AlertPush: on(j.AlertPush), SilenceAlerts: on(j.SilenceAlerts), AnalysisWeekly: on(j.AnalysisWeekly),
		AnalysisMonthly: on(j.AnalysisMonthly), AnalysisToChat: on(j.AnalysisToChat), AnalysisRequestedAt: j.AnalysisRequestedAt,
	}
}

func loadBoardSettings(ctx context.Context, q querier, boardID int64) (BoardSettings, error) {
	var raw []byte
	var paused bool
	if err := q.QueryRow(ctx, `SELECT settings, paused FROM metrics.boards WHERE id = $1`, boardID).Scan(&raw, &paused); err != nil {
		return BoardSettings{}, fmt.Errorf("metrics: board settings: %w", err)
	}
	set := decodeBoardSettings(raw)
	set.Paused = paused
	return set, nil
}

// GetBoardSettings returns the settings of a board of the owner.
func (s *Service) GetBoardSettings(ctx context.Context, owner, boardID int64) (BoardSettings, error) {
	var out BoardSettings
	err := s.inBoard(ctx, owner, boardID, false, func(tx pgx.Tx) error {
		var err error
		out, err = loadBoardSettings(ctx, tx, boardID)
		return err
	})
	return out, err
}

// SetBoardSettings replaces the settings of a board of the owner (not
// AnalysisRequestedAt). Resuming a paused board makes its sources read what
// they missed.
func (s *Service) SetBoardSettings(ctx context.Context, owner, boardID int64, set BoardSettings) (BoardSettings, error) {
	var out BoardSettings
	err := s.inBoard(ctx, owner, boardID, true, func(tx pgx.Tx) error {
		var wasPaused bool
		if err := tx.QueryRow(ctx, `SELECT paused FROM metrics.boards WHERE id = $1`, boardID).Scan(&wasPaused); err != nil {
			return fmt.Errorf("metrics: board settings: %w", err)
		}
		if _, err := tx.Exec(ctx, `
			UPDATE metrics.boards SET settings = settings || jsonb_build_object('alert_push', $2::boolean, 'silence_alerts', $3::boolean,
				'analysis_weekly', $4::boolean, 'analysis_monthly', $5::boolean, 'analysis_to_chat', $6::boolean),
				paused = $7, updated_at = now() WHERE id = $1`,
			boardID, set.AlertPush, set.SilenceAlerts, set.AnalysisWeekly, set.AnalysisMonthly, set.AnalysisToChat, set.Paused); err != nil {
			return fmt.Errorf("metrics: board settings: %w", err)
		}
		if wasPaused && !set.Paused {
			// Its sources read what came while the board was paused.
			if _, err := tx.Exec(ctx, `UPDATE metrics.sources SET reread = true WHERE board_id = $1 AND NOT paused AND kind = 'chat'`, boardID); err != nil {
				return fmt.Errorf("metrics: resume sources: %w", err)
			}
		}
		var err error
		out, err = loadBoardSettings(ctx, tx, boardID)
		return err
	})
	if err != nil {
		return BoardSettings{}, err
	}
	if !out.Paused {
		s.Kick()
	}
	return out, nil
}
