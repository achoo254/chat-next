package metrics

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

// What the web screens need beyond the catalogue: pausing and removing a
// source, the chats the owner reads, a metric's series for the chart, the
// order of the tiles, analyses and their suggestions, and the export.

// SetSourcePaused pauses or resumes a source of the owner. A resumed
// source reads what it missed (within its backfill window).
func (s *Service) SetSourcePaused(ctx context.Context, owner, sourceID int64, paused bool) (Source, error) {
	var out Source
	err := s.inSource(ctx, owner, sourceID, true, func(tx pgx.Tx, _ sourceRow) error {
		// Resuming asks the source to go through its messages again, which
		// also wakes it to read what came while it was paused.
		if _, err := tx.Exec(ctx, `UPDATE metrics.sources SET paused = $2, reread = reread OR NOT $2 WHERE id = $1`, sourceID, paused); err != nil {
			return fmt.Errorf("metrics: pause source: %w", err)
		}
		src, err := ownedSource(ctx, tx, owner, sourceID, false)
		out = src.Source
		return err
	})
	if err == nil && !paused {
		s.Kick()
	}
	return out, err
}

// DeleteSource removes a source of the owner with its templates, items and
// the values it read; values typed by hand under it go too (they belong to
// it). Messages in the chat are untouched.
func (s *Service) DeleteSource(ctx context.Context, owner, sourceID int64) error {
	return s.inSource(ctx, owner, sourceID, true, func(tx pgx.Tx, _ sourceRow) error {
		rows, err := tx.Query(ctx, `SELECT DISTINCT metric_id FROM metrics.points WHERE source_id = $1`, sourceID)
		if err != nil {
			return fmt.Errorf("metrics: source values: %w", err)
		}
		metricIDs, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		if err != nil {
			return fmt.Errorf("metrics: source values: %w", err)
		}
		if _, err := tx.Exec(ctx, `DELETE FROM metrics.sources WHERE id = $1`, sourceID); err != nil {
			return fmt.Errorf("metrics: delete source: %w", err)
		}
		for _, id := range metricIDs {
			if err := refreshConflicts(ctx, tx, id, nil); err != nil {
				return err
			}
			if err := refreshFills(ctx, tx, id); err != nil {
				return err
			}
		}
		return nil
	})
}

// SourceCounts are what a source card shows besides the source.
type SourceCounts struct {
	Templates, Metrics, Unmatched int32
}

// SourceCounts returns, for the sources of a board of the owner, how many
// templates and bound metrics each has and how many of its items did not
// match (the ones to look at).
func (s *Service) SourceCounts(ctx context.Context, owner, boardID int64) (map[int64]SourceCounts, error) {
	out := map[int64]SourceCounts{}
	err := s.inBoard(ctx, owner, boardID, false, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT s.id,
				(SELECT count(*) FROM metrics.templates t WHERE t.source_id = s.id)::int,
				(SELECT count(*) FROM metrics.metric_bindings b WHERE b.source_id = s.id)::int,
				(SELECT count(*) FROM metrics.raw_items r WHERE r.source_id = s.id AND r.status = 'unmatched')::int
			FROM metrics.sources s WHERE s.board_id = $1`, boardID)
		if err != nil {
			return fmt.Errorf("metrics: source counts: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var id int64
			var c SourceCounts
			if err := rows.Scan(&id, &c.Templates, &c.Metrics, &c.Unmatched); err != nil {
				return fmt.Errorf("metrics: source counts: %w", err)
			}
			out[id] = c
		}
		return rows.Err()
	})
	return out, err
}

// SourceChat is a chat a source of the owner reads.
type SourceChat struct {
	ChatID, SourceID, BoardID int64
	SourceName, BoardName     string
	Paused                    bool
}

// ListSourceChats returns the chat sources of the owner on every board,
// for the chat screens (the chip, the group's info panel).
func (s *Service) ListSourceChats(ctx context.Context, owner int64) ([]SourceChat, error) {
	if err := s.check(owner); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `
		SELECT s.chat_id, s.id, b.id, s.name, b.name, s.paused OR b.paused FROM metrics.sources s JOIN metrics.boards b ON b.id = s.board_id
		WHERE b.owner_id = $1 AND s.kind = 'chat' AND s.chat_id IS NOT NULL ORDER BY s.id`, owner)
	if err != nil {
		return nil, fmt.Errorf("metrics: source chats: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (SourceChat, error) {
		var c SourceChat
		err := r.Scan(&c.ChatID, &c.SourceID, &c.BoardID, &c.SourceName, &c.BoardName, &c.Paused)
		return c, err
	})
	if err != nil {
		return nil, fmt.Errorf("metrics: source chats: %w", err)
	}
	return list, nil
}

// SeriesPoint is the value shown for one period of a metric.
type SeriesPoint struct {
	Start time.Time
	Value string
}

// Series is a metric's values inside one view period and the one before,
// period by period of the metric (a day metric viewed by month: its days).
type Series struct {
	Metric               Metric
	Period               string
	Start, PreviousStart time.Time
	Current, Previous    []SeriesPoint
}

// GetSeries returns the series of a metric of the owner for the chart.
func (s *Service) GetSeries(ctx context.Context, owner, metricID int64, view string, at time.Time) (Series, error) {
	if !slices.Contains(viewPeriods, view) {
		return Series{}, invalid("unknown view period")
	}
	if err := s.check(owner); err != nil {
		return Series{}, err
	}
	if at.IsZero() {
		at = s.now()
	}
	var out Series
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		m, err := ownedMetric(ctx, tx, owner, metricID, false)
		if err != nil {
			return err
		}
		period := view
		if periodRank[m.Period] > periodRank[view] {
			period = m.Period
		}
		start := bucketStart(at, period)
		end := bucketNext(start, period)
		prev := bucketStart(start.Add(-time.Hour), period)
		rows, err := tx.Query(ctx, `SELECT `+pointColumns+` FROM metrics.points p WHERE p.metric_id = $1 AND p.period_start >= $2 AND p.period_start < $3`,
			metricID, prev, end)
		if err != nil {
			return fmt.Errorf("metrics: load values: %w", err)
		}
		pts, err := pgx.CollectRows(rows, scanPoint)
		if err != nil {
			return fmt.Errorf("metrics: load values: %w", err)
		}
		out = Series{Metric: m, Period: period, Start: start, PreviousStart: prev}
		for _, p := range shownByPeriod(m, pts) {
			sp := SeriesPoint{Start: p.start, Value: p.text}
			if p.start.Before(start) {
				out.Previous = append(out.Previous, sp)
			} else {
				out.Current = append(out.Current, sp)
			}
		}
		return nil
	})
	return out, err
}

// ReorderMetrics sets the order of the metrics of a board of the owner:
// ids in the order wanted (the pinned tiles first, as the owner dragged
// them); metrics not named keep their place after them.
func (s *Service) ReorderMetrics(ctx context.Context, owner, boardID int64, ids []int64) ([]Metric, error) {
	if len(ids) > MaxMetricsPerBoard {
		return nil, invalid("too many metrics")
	}
	var out []Metric
	err := s.inBoard(ctx, owner, boardID, true, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `
			UPDATE metrics.metrics m SET sort = x.ord::int FROM unnest($2::bigint[]) WITH ORDINALITY AS x(id, ord)
			WHERE m.id = x.id AND m.board_id = $1`, boardID, ids); err != nil {
			return fmt.Errorf("metrics: reorder: %w", err)
		}
		if _, err := tx.Exec(ctx, `
			UPDATE metrics.metrics SET sort = $3 + sort WHERE board_id = $1 AND NOT (id = ANY($2))`, boardID, ids, len(ids)+1); err != nil {
			return fmt.Errorf("metrics: reorder: %w", err)
		}
		var err error
		out, err = boardMetrics(ctx, tx, boardID)
		return err
	})
	return out, err
}

// Suggestion statuses.
var suggestionStatuses = []string{"new", "watching", "dismissed"}

// Suggestion is an idea an analysis left the owner.
type Suggestion struct {
	ID       int64
	Text     string
	Status   string
	StatusAt time.Time
}

// Analysis is an AI analysis of a board (written by the owner's machine).
type Analysis struct {
	ID           int64
	Kind         string
	PeriodStart  time.Time
	KBDocumentID string
	SourcesUsed  []int64
	CreatedAt    time.Time
	Suggestions  []Suggestion
	// NeedsReview: a number of the text matched no figure the AI read.
	NeedsReview bool
}

// ListAnalyses returns the analyses of a board of the owner, the latest
// period first, of one kind (week or month; "" both), with their
// suggestions.
func (s *Service) ListAnalyses(ctx context.Context, owner, boardID int64, kind string) ([]Analysis, error) {
	if kind != "" && kind != "week" && kind != "month" {
		return nil, invalid("unknown analysis kind")
	}
	var out []Analysis
	err := s.inBoard(ctx, owner, boardID, false, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT id, kind, period_start::timestamp AT TIME ZONE 'Asia/Saigon', coalesce(kb_document_id::text, ''), sources_used, created_at, needs_review
			FROM metrics.analyses WHERE board_id = $1 AND ($2 = '' OR kind = $2) ORDER BY period_start DESC, id DESC LIMIT 100`, boardID, kind)
		if err != nil {
			return fmt.Errorf("metrics: list analyses: %w", err)
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Analysis, error) {
			var a Analysis
			err := r.Scan(&a.ID, &a.Kind, &a.PeriodStart, &a.KBDocumentID, &a.SourcesUsed, &a.CreatedAt, &a.NeedsReview)
			return a, err
		})
		if err != nil {
			return fmt.Errorf("metrics: list analyses: %w", err)
		}
		if len(out) == 0 {
			return nil
		}
		ids := make([]int64, 0, len(out))
		at := map[int64]int{}
		for i, a := range out {
			ids = append(ids, a.ID)
			at[a.ID] = i
		}
		rows, err = tx.Query(ctx, `SELECT analysis_id, id, text, status, status_at FROM metrics.suggestions WHERE analysis_id = ANY($1) ORDER BY id`, ids)
		if err != nil {
			return fmt.Errorf("metrics: list suggestions: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var analysisID int64
			var sg Suggestion
			if err := rows.Scan(&analysisID, &sg.ID, &sg.Text, &sg.Status, &sg.StatusAt); err != nil {
				return fmt.Errorf("metrics: list suggestions: %w", err)
			}
			out[at[analysisID]].Suggestions = append(out[at[analysisID]].Suggestions, sg)
		}
		return rows.Err()
	})
	return out, err
}

// SetSuggestionStatus marks a suggestion of the owner new, watching or
// dismissed.
func (s *Service) SetSuggestionStatus(ctx context.Context, owner, suggestionID int64, status string) (Suggestion, error) {
	if !slices.Contains(suggestionStatuses, status) {
		return Suggestion{}, invalid("unknown suggestion status")
	}
	if err := s.check(owner); err != nil {
		return Suggestion{}, err
	}
	var out Suggestion
	err := s.pool.QueryRow(ctx, `
		UPDATE metrics.suggestions g SET status = $3, status_at = CASE WHEN g.status = $3 THEN g.status_at ELSE now() END
		FROM metrics.analyses a JOIN metrics.boards b ON b.id = a.board_id
		WHERE g.id = $1 AND a.id = g.analysis_id AND b.owner_id = $2
		RETURNING g.id, g.text, g.status, g.status_at`, suggestionID, owner, status).Scan(&out.ID, &out.Text, &out.Status, &out.StatusAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return Suggestion{}, ErrNotFound
	}
	if err != nil {
		return Suggestion{}, fmt.Errorf("metrics: suggestion status: %w", err)
	}
	return out, nil
}

// RequestAnalysis records that the owner asked for an analysis of a board
// now; the owner's machine picks it up (the server never runs an AI).
func (s *Service) RequestAnalysis(ctx context.Context, owner, boardID int64) (BoardSettings, error) {
	var out BoardSettings
	err := s.inBoard(ctx, owner, boardID, true, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `
			UPDATE metrics.boards SET settings = settings || jsonb_build_object('analysis_requested_at', $2::timestamptz) WHERE id = $1`,
			boardID, s.now()); err != nil {
			return fmt.Errorf("metrics: request analysis: %w", err)
		}
		var err error
		out, err = loadBoardSettings(ctx, tx, boardID)
		return err
	})
	return out, err
}

// ExportOwner returns the metric boards of an account for its personal
// data export (package privacy), one JSON array per part, read in tx: no
// webhook secret (the sealed token), no operation ids. A file version is
// listed by name, size and SHA-256; its bytes are not copied. Every part
// is an empty array when the account has no board.
func ExportOwner(ctx context.Context, tx pgx.Tx, ownerID int64) (map[string]json.RawMessage, error) {
	parts := []struct{ name, sql string }{
		{"boards", `SELECT coalesce(jsonb_agg(to_jsonb(b) - 'owner_id' ORDER BY b.id), '[]') FROM metrics.boards b WHERE b.owner_id = $1`},
		{"sources", `SELECT coalesce(jsonb_agg(to_jsonb(s) - 'secret_sealed' ORDER BY s.id), '[]') FROM metrics.sources s
			JOIN metrics.boards b ON b.id = s.board_id WHERE b.owner_id = $1`},
		{"templates", `SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.id), '[]') FROM metrics.templates t
			JOIN metrics.sources s ON s.id = t.source_id JOIN metrics.boards b ON b.id = s.board_id WHERE b.owner_id = $1`},
		{"metrics", `SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.id), '[]') FROM metrics.metrics m
			JOIN metrics.boards b ON b.id = m.board_id WHERE b.owner_id = $1`},
		{"bindings", `SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.metric_id, x.source_id), '[]') FROM metrics.metric_bindings x
			JOIN metrics.metrics m ON m.id = x.metric_id JOIN metrics.boards b ON b.id = m.board_id WHERE b.owner_id = $1`},
		{"raw_items", `SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.id), '[]') FROM metrics.raw_items r
			JOIN metrics.sources s ON s.id = r.source_id JOIN metrics.boards b ON b.id = s.board_id WHERE b.owner_id = $1`},
		{"points", `SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY p.id), '[]') FROM metrics.points p
			JOIN metrics.metrics m ON m.id = p.metric_id JOIN metrics.boards b ON b.id = m.board_id WHERE b.owner_id = $1`},
		{"point_edits", `SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.id), '[]') FROM metrics.point_edits e
			JOIN metrics.points p ON p.id = e.point_id JOIN metrics.metrics m ON m.id = p.metric_id
			JOIN metrics.boards b ON b.id = m.board_id WHERE b.owner_id = $1`},
		{"conflicts", `SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.metric_id, c.period_start), '[]') FROM metrics.conflicts c
			JOIN metrics.metrics m ON m.id = c.metric_id JOIN metrics.boards b ON b.id = m.board_id WHERE b.owner_id = $1`},
		{"alerts", `SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.id), '[]') FROM metrics.alerts a
			JOIN metrics.boards b ON b.id = a.board_id WHERE b.owner_id = $1`},
		{"analyses", `SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.id), '[]') FROM metrics.analyses a
			JOIN metrics.boards b ON b.id = a.board_id WHERE b.owner_id = $1`},
		{"suggestions", `SELECT coalesce(jsonb_agg(to_jsonb(g) ORDER BY g.id), '[]') FROM metrics.suggestions g
			JOIN metrics.analyses a ON a.id = g.analysis_id JOIN metrics.boards b ON b.id = a.board_id WHERE b.owner_id = $1`},
		{"file_versions", `SELECT coalesce(jsonb_agg(to_jsonb(v) ORDER BY v.id), '[]') FROM metrics.file_versions v
			JOIN metrics.sources s ON s.id = v.source_id JOIN metrics.boards b ON b.id = s.board_id WHERE b.owner_id = $1`},
		{"webhook_dead_letters", `SELECT coalesce(jsonb_agg(to_jsonb(d) ORDER BY d.id), '[]') FROM metrics.webhook_dead_letters d
			JOIN metrics.sources s ON s.id = d.source_id JOIN metrics.boards b ON b.id = s.board_id WHERE b.owner_id = $1`},
		{"notes", `SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.id), '[]') FROM metrics.notes x
			JOIN metrics.sources s ON s.id = x.source_id JOIN metrics.boards b ON b.id = s.board_id WHERE b.owner_id = $1`},
		{"entry_log", `SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.id), '[]') FROM metrics.entry_log e
			JOIN metrics.sources s ON s.id = e.source_id JOIN metrics.boards b ON b.id = s.board_id WHERE b.owner_id = $1`},
	}
	out := make(map[string]json.RawMessage, len(parts))
	for _, p := range parts {
		var raw []byte
		if err := tx.QueryRow(ctx, p.sql, ownerID).Scan(&raw); err != nil {
			return nil, fmt.Errorf("metrics: export %s: %w", p.name, err)
		}
		out[p.name] = raw
	}
	return out, nil
}
