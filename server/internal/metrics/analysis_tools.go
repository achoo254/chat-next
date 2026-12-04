package metrics

import (
	"context"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

// What the AI analysis reads (ADR 0036, phase 7), through the chat's
// read-only metrics_* MCP tools, as the owner: boards with the names of
// their metrics and sources, number series per metric and period, open
// alerts, suggestions and the owner's own notes. Never a message, a file, a
// webhook body or anything that points at one (chat ids, seqs, versions):
// only names, kinds, periods and numbers.

// MaxToolDays bounds the range of one series read.
const MaxToolDays = 400

// ToolMetric is a metric as the AI sees it.
type ToolMetric struct {
	ID        int64  `json:"id"`
	Name      string `json:"name"`
	Unit      string `json:"unit"`
	Period    string `json:"period"`
	Aggregate string `json:"aggregate"`
	// Target is "" when none.
	Target string `json:"target,omitempty"`
}

// ToolSource is a source as the AI sees it: its name and state, no
// configuration.
type ToolSource struct {
	ID     int64  `json:"id"`
	Name   string `json:"name"`
	Kind   string `json:"kind"`
	Status string `json:"status"`
	Paused bool   `json:"paused"`
	// LastItemAt is YYYY-MM-DD of the newest item read; "" before the first.
	LastItemAt string `json:"last_item_at,omitempty"`
}

// ToolBoard is a board of the owner with its metrics and sources.
type ToolBoard struct {
	ID      int64        `json:"id"`
	Name    string       `json:"name"`
	Paused  bool         `json:"paused"`
	Metrics []ToolMetric `json:"metrics"`
	Sources []ToolSource `json:"sources"`
}

func dayText(t time.Time) string { return t.In(saigon).Format(time.DateOnly) }

// ToolBoards returns the owner's boards.
func (s *Service) ToolBoards(ctx context.Context, owner int64) ([]ToolBoard, error) {
	boards, err := s.ListBoards(ctx, owner)
	if err != nil {
		return nil, err
	}
	out := make([]ToolBoard, 0, len(boards))
	for _, b := range boards {
		tb := ToolBoard{ID: b.ID, Name: b.Name, Paused: b.Paused, Metrics: []ToolMetric{}, Sources: []ToolSource{}}
		err := s.inBoard(ctx, owner, b.ID, false, func(tx pgx.Tx) error {
			list, err := boardMetrics(ctx, tx, b.ID)
			if err != nil {
				return err
			}
			for _, m := range list {
				tb.Metrics = append(tb.Metrics, ToolMetric{ID: m.ID, Name: m.Name, Unit: m.Unit, Period: m.Period, Aggregate: m.Aggregate, Target: m.Target})
			}
			rows, err := tx.Query(ctx, `
				SELECT `+sourceColumns+` FROM metrics.sources s JOIN metrics.boards b ON b.id = s.board_id WHERE s.board_id = $1 ORDER BY s.id`, b.ID)
			if err != nil {
				return fmt.Errorf("metrics: list sources: %w", err)
			}
			srcs, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (sourceRow, error) { return scanSource(r) })
			if err != nil {
				return fmt.Errorf("metrics: list sources: %w", err)
			}
			for _, src := range srcs {
				ts := ToolSource{ID: src.ID, Name: src.Name, Kind: src.Kind, Status: src.Status, Paused: src.Paused}
				if src.LastItemAt != nil {
					ts.LastItemAt = dayText(*src.LastItemAt)
				}
				tb.Sources = append(tb.Sources, ts)
			}
			return nil
		})
		if err != nil {
			return nil, err
		}
		out = append(out, tb)
	}
	return out, nil
}

// ToolValue is one source's value of a period.
type ToolValue struct {
	SourceID int64  `json:"source_id"`
	Value    string `json:"value"`
	Manual   bool   `json:"manual,omitempty"`
}

// ToolPoint is the value of a period (the one the metric's rule shows)
// and every source's.
type ToolPoint struct {
	// PeriodStart is YYYY-MM-DD.
	PeriodStart string      `json:"period_start"`
	Value       string      `json:"value"`
	Sources     []ToolValue `json:"sources"`
}

// ToolSeries is a metric's values in a range, oldest first.
type ToolSeries struct {
	ToolMetric
	Points []ToolPoint `json:"points"`
}

// ToolNote is a note the owner typed on a manual source.
type ToolNote struct {
	PeriodStart string `json:"period_start"`
	// Metric is the metric's name, "" for a note on the period alone.
	Metric string `json:"metric,omitempty"`
	Source string `json:"source"`
	Text   string `json:"text"`
}

// ToolSeriesResult is what metrics_series answers.
type ToolSeriesResult struct {
	Board  string       `json:"board"`
	From   string       `json:"from"`
	To     string       `json:"to"`
	Series []ToolSeries `json:"series"`
	Notes  []ToolNote   `json:"notes"`
}

// ToolSeriesOf returns the values of the metrics of a board of the owner
// (one metric when metricID is not 0) whose periods start in [from, to],
// days in Asia/Saigon, at most MaxToolDays apart, with the notes of that
// range.
func (s *Service) ToolSeriesOf(ctx context.Context, owner, boardID, metricID int64, from, to time.Time) (ToolSeriesResult, error) {
	if from.IsZero() || to.IsZero() || to.Before(from) || to.Sub(from) > MaxToolDays*24*time.Hour {
		return ToolSeriesResult{}, invalid(fmt.Sprintf("from and to are YYYY-MM-DD, from first, at most %d days apart", MaxToolDays))
	}
	end := to.AddDate(0, 0, 1)
	out := ToolSeriesResult{From: dayText(from), To: dayText(to), Series: []ToolSeries{}, Notes: []ToolNote{}}
	err := s.inBoard(ctx, owner, boardID, false, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, `SELECT name FROM metrics.boards WHERE id = $1`, boardID).Scan(&out.Board); err != nil {
			return fmt.Errorf("metrics: board: %w", err)
		}
		list, err := boardMetrics(ctx, tx, boardID)
		if err != nil {
			return err
		}
		found := metricID == 0
		names := map[int64]string{}
		for _, m := range list {
			names[m.ID] = m.Name
			if metricID != 0 && m.ID != metricID {
				continue
			}
			found = true
			rows, err := tx.Query(ctx, `SELECT `+pointColumns+` FROM metrics.points p WHERE p.metric_id = $1 AND p.period_start >= $2 AND p.period_start < $3`,
				m.ID, from, end)
			if err != nil {
				return fmt.Errorf("metrics: load values: %w", err)
			}
			pts, err := pgx.CollectRows(rows, scanPoint)
			if err != nil {
				return fmt.Errorf("metrics: load values: %w", err)
			}
			ts := ToolSeries{ToolMetric: ToolMetric{ID: m.ID, Name: m.Name, Unit: m.Unit, Period: m.Period, Aggregate: m.Aggregate, Target: m.Target}, Points: []ToolPoint{}}
			for _, p := range shownByPeriod(m, pts) {
				tp := ToolPoint{PeriodStart: dayText(p.start), Value: p.text, Sources: []ToolValue{}}
				for _, q := range pts {
					if q.start.Equal(p.start) {
						tp.Sources = append(tp.Sources, ToolValue{SourceID: q.sourceID, Value: q.text, Manual: q.manual})
					}
				}
				ts.Points = append(ts.Points, tp)
			}
			out.Series = append(out.Series, ts)
		}
		if !found {
			return ErrNotFound
		}
		rows, err := tx.Query(ctx, `
			SELECT x.period_start, coalesce(x.metric_id, 0), s.name, x.text FROM metrics.notes x JOIN metrics.sources s ON s.id = x.source_id
			WHERE s.board_id = $1 AND x.period_start >= $2 AND x.period_start < $3 AND ($4 = 0 OR x.metric_id IS NULL OR x.metric_id = $4)
			ORDER BY x.period_start, x.id LIMIT 200`, boardID, from, end, metricID)
		if err != nil {
			return fmt.Errorf("metrics: notes: %w", err)
		}
		out.Notes, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (ToolNote, error) {
			var n ToolNote
			var start time.Time
			var mid int64
			err := r.Scan(&start, &mid, &n.Source, &n.Text)
			n.PeriodStart, n.Metric = dayText(start), names[mid]
			return n, err
		})
		if err != nil {
			return fmt.Errorf("metrics: notes: %w", err)
		}
		return nil
	})
	return out, err
}

// ToolAlert is an open alert of a board.
type ToolAlert struct {
	Kind string `json:"kind"`
	// Source or Metric names what it is about.
	Source      string `json:"source,omitempty"`
	Metric      string `json:"metric,omitempty"`
	PeriodStart string `json:"period_start,omitempty"`
	OpenedAt    string `json:"opened_at"`
}

// ToolAlerts returns the open alerts of a board of the owner.
func (s *Service) ToolAlerts(ctx context.Context, owner, boardID int64) ([]ToolAlert, error) {
	alerts, err := s.ListAlerts(ctx, owner, boardID, false)
	if err != nil {
		return nil, err
	}
	board, err := s.boardNamesOf(ctx, owner, boardID)
	if err != nil {
		return nil, err
	}
	out := make([]ToolAlert, 0, len(alerts))
	for _, a := range alerts {
		ta := ToolAlert{Kind: a.Kind, Source: board.sources[a.SourceID], Metric: board.metrics[a.MetricID], OpenedAt: dayText(a.OpenedAt)}
		if a.PeriodStart != nil {
			ta.PeriodStart = dayText(*a.PeriodStart)
		}
		out = append(out, ta)
	}
	return out, nil
}

type boardNames struct {
	metrics, sources map[int64]string
}

// boardNamesOf returns the names of a board's metrics and sources.
func (s *Service) boardNamesOf(ctx context.Context, owner, boardID int64) (boardNames, error) {
	out := boardNames{metrics: map[int64]string{}, sources: map[int64]string{}}
	err := s.inBoard(ctx, owner, boardID, false, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT 'm', id, name FROM metrics.metrics WHERE board_id = $1 UNION ALL SELECT 's', id, name FROM metrics.sources WHERE board_id = $1`, boardID)
		if err != nil {
			return fmt.Errorf("metrics: names: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var kind, name string
			var id int64
			if err := rows.Scan(&kind, &id, &name); err != nil {
				return fmt.Errorf("metrics: names: %w", err)
			}
			if kind == "m" {
				out.metrics[id] = name
			} else {
				out.sources[id] = name
			}
		}
		return rows.Err()
	})
	return out, err
}

// ToolSuggestion is a suggestion of an earlier analysis.
type ToolSuggestion struct {
	Text   string `json:"text"`
	Status string `json:"status"`
	// Kind and PeriodStart name the analysis it came from.
	Kind        string `json:"kind"`
	PeriodStart string `json:"period_start"`
}

// ToolSuggestions returns the suggestions of a board of the owner with a
// status ("" any), the newest analysis first (at most 200).
func (s *Service) ToolSuggestions(ctx context.Context, owner, boardID int64, status string) ([]ToolSuggestion, error) {
	if status != "" && !slices.Contains(suggestionStatuses, status) {
		return nil, invalid("status is new, watching or dismissed")
	}
	list, err := s.ListAnalyses(ctx, owner, boardID, "")
	if err != nil {
		return nil, err
	}
	out := []ToolSuggestion{}
	for _, a := range list {
		for _, g := range a.Suggestions {
			if (status == "" || g.Status == status) && len(out) < 200 {
				out = append(out, ToolSuggestion{Text: g.Text, Status: g.Status, Kind: a.Kind, PeriodStart: dayText(a.PeriodStart)})
			}
		}
	}
	return out, nil
}
