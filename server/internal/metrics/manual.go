package metrics

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"app.local/server/internal/metrics/reader"
	"github.com/jackc/pgx/v5"
)

// The manual source (ADR 0036, phase 6): the owner types a value for a
// metric and a period (SetPoint, as for any source), or a note with no
// number attached to a period (and a metric), for the AI to read with the
// figures later. Every value and note typed, and every note removed, has a
// row in metrics.entry_log. A webhook source's plain-text bodies are read
// with text templates taught from a sample text the owner pastes.

// MaxNoteRunes bounds a note.
const MaxNoteRunes = 2000

// logValue records a value the owner typed.
func logValue(ctx context.Context, tx pgx.Tx, owner, sourceID, metricID int64, start time.Time, value string) error {
	if _, err := tx.Exec(ctx, `
		INSERT INTO metrics.entry_log (source_id, metric_id, period_start, kind, value, by_user) VALUES ($1, $2, $3, 'value', $4::text::numeric, $5)`,
		sourceID, metricID, start, value, owner); err != nil {
		return fmt.Errorf("metrics: log entry: %w", err)
	}
	return nil
}

// Note is a note the owner attached to a period.
type Note struct {
	ID          int64
	SourceID    int64
	MetricID    int64
	PeriodStart time.Time
	Text        string
	CreatedAt   time.Time
}

// AddNote attaches a note to the period holding day (of the metric's
// period when a metric is named, else the day) on a source of the owner.
func (s *Service) AddNote(ctx context.Context, owner, sourceID, metricID int64, day time.Time, text string) (Note, error) {
	if err := s.check(owner); err != nil {
		return Note{}, err
	}
	text = strings.TrimSpace(text)
	if n := utf8.RuneCountInString(text); n == 0 || n > MaxNoteRunes || !utf8.ValidString(text) {
		return Note{}, invalid(fmt.Sprintf("a note is 1 to %d characters", MaxNoteRunes))
	}
	var out Note
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		src, err := ownedSource(ctx, tx, owner, sourceID, false)
		if err != nil {
			return err
		}
		period := "day"
		var metric *int64
		if metricID != 0 {
			m, err := ownedMetric(ctx, tx, owner, metricID, false)
			if err != nil {
				return err
			}
			if m.BoardID != src.BoardID {
				return ErrNotFound
			}
			if m.Period != "point" {
				period = m.Period
			}
			metric = &metricID
		}
		start := bucketStart(time.Date(day.Year(), day.Month(), day.Day(), 12, 0, 0, 0, saigon), period)
		out = Note{SourceID: sourceID, MetricID: metricID, PeriodStart: start, Text: text}
		if err := tx.QueryRow(ctx, `
			INSERT INTO metrics.notes (source_id, metric_id, period_start, text, created_by) VALUES ($1, $2, $3, $4, $5)
			RETURNING id, created_at`, sourceID, metric, start, text, owner).Scan(&out.ID, &out.CreatedAt); err != nil {
			return fmt.Errorf("metrics: add note: %w", err)
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO metrics.entry_log (source_id, metric_id, period_start, kind, note_id, by_user) VALUES ($1, $2, $3, 'note', $4, $5)`,
			sourceID, metric, start, out.ID, owner); err != nil {
			return fmt.Errorf("metrics: log entry: %w", err)
		}
		return nil
	})
	return out, err
}

// DeleteNote removes a note of the owner (its log row stays).
func (s *Service) DeleteNote(ctx context.Context, owner, noteID int64) error {
	if err := s.check(owner); err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var n Note
		err := tx.QueryRow(ctx, `
			DELETE FROM metrics.notes x USING metrics.sources s, metrics.boards b
			WHERE x.id = $1 AND s.id = x.source_id AND b.id = s.board_id AND b.owner_id = $2
			RETURNING x.source_id, coalesce(x.metric_id, 0), x.period_start`, noteID, owner).Scan(&n.SourceID, &n.MetricID, &n.PeriodStart)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("metrics: delete note: %w", err)
		}
		var metric *int64
		if n.MetricID != 0 {
			metric = &n.MetricID
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO metrics.entry_log (source_id, metric_id, period_start, kind, note_id, by_user) VALUES ($1, $2, $3, 'note_deleted', $4, $5)`,
			n.SourceID, metric, n.PeriodStart, noteID, owner); err != nil {
			return fmt.Errorf("metrics: log entry: %w", err)
		}
		return nil
	})
}

// ListNotes returns the notes of a board of the owner, the latest period
// first (at most 200).
func (s *Service) ListNotes(ctx context.Context, owner, boardID int64) ([]Note, error) {
	var out []Note
	err := s.inBoard(ctx, owner, boardID, false, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT x.id, x.source_id, coalesce(x.metric_id, 0), x.period_start, x.text, x.created_at
			FROM metrics.notes x JOIN metrics.sources s ON s.id = x.source_id
			WHERE s.board_id = $1 ORDER BY x.period_start DESC, x.id DESC LIMIT 200`, boardID)
		if err != nil {
			return fmt.Errorf("metrics: list notes: %w", err)
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Note, error) {
			var n Note
			err := r.Scan(&n.ID, &n.SourceID, &n.MetricID, &n.PeriodStart, &n.Text, &n.CreatedAt)
			return n, err
		})
		if err != nil {
			return fmt.Errorf("metrics: list notes: %w", err)
		}
		return nil
	})
	return out, err
}

// Entry is one row of the entry log.
type Entry struct {
	ID          int64
	SourceID    int64
	MetricID    int64
	PeriodStart time.Time
	// Kind: value, note or note_deleted.
	Kind   string
	Value  string
	NoteID int64
	At     time.Time
}

// ListEntries returns the entry log of a board of the owner, the latest
// first (at most 200).
func (s *Service) ListEntries(ctx context.Context, owner, boardID int64) ([]Entry, error) {
	var out []Entry
	err := s.inBoard(ctx, owner, boardID, false, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT e.id, e.source_id, coalesce(e.metric_id, 0), e.period_start, e.kind, coalesce(e.value::text, ''), coalesce(e.note_id, 0), e.at
			FROM metrics.entry_log e JOIN metrics.sources s ON s.id = e.source_id
			WHERE s.board_id = $1 ORDER BY e.at DESC, e.id DESC LIMIT 200`, boardID)
		if err != nil {
			return fmt.Errorf("metrics: list entries: %w", err)
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Entry, error) {
			var e Entry
			err := r.Scan(&e.ID, &e.SourceID, &e.MetricID, &e.PeriodStart, &e.Kind, &e.Value, &e.NoteID, &e.At)
			if e.Value != "" {
				e.Value = formatRat(mustRat(e.Value))
			}
			return e, err
		})
		if err != nil {
			return fmt.Errorf("metrics: list entries: %w", err)
		}
		return nil
	})
	return out, err
}

// CreateTextTemplate learns a text template for a webhook source of the
// owner from a sample text pasted by the owner and the numbers marked in
// it (as from a chat message).
func (s *Service) CreateTextTemplate(ctx context.Context, owner, sourceID int64, sample string, marks []reader.Mark, opID string) (TemplateInfo, error) {
	tpl, err := reader.Learn(sample, marks)
	if err != nil {
		return TemplateInfo{}, markError(err)
	}
	return s.storeTemplate(ctx, owner, sourceID, "text", tpl, opID, func(src sourceRow) error {
		if src.Kind != "webhook" {
			return invalid("text templates from a sample text are for webhook sources")
		}
		return nil
	})
}

// PreviewText reads a sample text with marks on it (what a template
// learned from them would read); nothing is written.
func (s *Service) PreviewText(ctx context.Context, owner, sourceID int64, sample string, marks []reader.Mark) (reader.Result, error) {
	if err := s.check(owner); err != nil {
		return reader.Result{}, err
	}
	if _, err := ownedSource(ctx, s.pool, owner, sourceID, false); err != nil {
		return reader.Result{}, err
	}
	tpl, err := reader.Learn(sample, marks)
	if err != nil {
		return reader.Result{}, markError(err)
	}
	return tpl.ReadDraft(sample, s.now().In(saigon)), nil
}
