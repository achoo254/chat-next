package metrics

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// The AI analyses of a board (ADR 0036, phase 7). The server never runs an
// AI (ADR 0028): the owner's chosen tunelo machine asks which boards it
// analyses (AnalysisJobs), reads their figures through the chat's read-only
// metrics_* MCP tools, and posts the result here (PostAnalysis). One
// analysis per board, kind and period: a second one is dropped, unless the
// owner asked for an analysis now («Phân tích lại ngay») after the stored
// one was written, which it then replaces. The Markdown becomes a Knowledge
// document in a collection named after the board; the suggestions go into
// the board, never one the owner dismissed before; when the board's
// analysis_to_chat is on, the Assistant tells the owner in its chat.

// Bounds of a posted analysis.
const (
	MaxAnalysisBytes       = 40_000
	MaxAnalysisSuggestions = 10
	maxSuggestionRunes     = 1000
	// analysisChatRunes bounds the analysis text in the Assistant's message.
	analysisChatRunes = 3000
)

// AnalysisDocs saves an analysis as a Knowledge document of the owner in
// the collection named collection (made when missing): a new document, or
// a new version of docID when it is still the owner's; returns its id.
type AnalysisDocs interface {
	SaveMetricsAnalysis(ctx context.Context, owner int64, collection, title, markdown, docID string) (string, error)
}

// AnalysisChat sends the owner a message in the Assistant's chat.
type AnalysisChat interface {
	NotifyMetricsAnalysis(ctx context.Context, owner int64, text string) error
}

// SetAnalysisOutputs connects where analyses go besides the board (docs or
// chat may be nil: no document, no message). Call it before serving.
func (s *Service) SetAnalysisOutputs(docs AnalysisDocs, chat AnalysisChat, logger *slog.Logger) {
	s.docs, s.chat, s.logger = docs, chat, logger
}

// AnalysisBoard is a board as the analysing machine needs it.
type AnalysisBoard struct {
	ID              int64
	Name            string
	Weekly, Monthly bool
	// RequestedAt is when the owner last asked for an analysis now.
	RequestedAt *time.Time
	// LastWeek and LastMonth are the starts of the newest stored analyses
	// (nil none); LastWrittenAt when the newest of all was written.
	LastWeek, LastMonth *time.Time
	LastWrittenAt       *time.Time
}

// AnalysisJobs returns the owner's boards that are not paused.
func (s *Service) AnalysisJobs(ctx context.Context, owner int64) ([]AnalysisBoard, error) {
	if err := s.check(owner); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `
		SELECT b.id, b.name, b.settings,
			(SELECT max(period_start)::timestamp AT TIME ZONE 'Asia/Saigon' FROM metrics.analyses a WHERE a.board_id = b.id AND a.kind = 'week'),
			(SELECT max(period_start)::timestamp AT TIME ZONE 'Asia/Saigon' FROM metrics.analyses a WHERE a.board_id = b.id AND a.kind = 'month'),
			(SELECT max(updated_at) FROM metrics.analyses a WHERE a.board_id = b.id)
		FROM metrics.boards b WHERE b.owner_id = $1 AND NOT b.paused ORDER BY b.id`, owner)
	if err != nil {
		return nil, fmt.Errorf("metrics: analysis jobs: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (AnalysisBoard, error) {
		var b AnalysisBoard
		var raw []byte
		if err := r.Scan(&b.ID, &b.Name, &raw, &b.LastWeek, &b.LastMonth, &b.LastWrittenAt); err != nil {
			return b, err
		}
		set := decodeBoardSettings(raw)
		b.Weekly, b.Monthly, b.RequestedAt = set.AnalysisWeekly, set.AnalysisMonthly, set.AnalysisRequestedAt
		return b, nil
	})
	if err != nil {
		return nil, fmt.Errorf("metrics: analysis jobs: %w", err)
	}
	return out, nil
}

// AnalysisInput is an analysis a machine posts.
type AnalysisInput struct {
	BoardID int64
	// Kind: week or month.
	Kind        string
	PeriodStart time.Time
	Markdown    string
	Suggestions []string
	SourcesUsed []int64
	NeedsReview bool
}

// AnalysisStored is what PostAnalysis did.
type AnalysisStored struct {
	Stored       bool
	ID           int64
	KBDocumentID string
}

func (in AnalysisInput) clean(now time.Time) (AnalysisInput, error) {
	if in.Kind != "week" && in.Kind != "month" {
		return in, invalid("kind is week or month")
	}
	start := in.PeriodStart.In(saigon)
	if !bucketStart(start, in.Kind).Equal(start) || !start.Before(now) {
		return in, invalid("period_start is the first day of a week (Monday) or month that has begun")
	}
	in.PeriodStart = start
	in.Markdown = strings.TrimSpace(in.Markdown)
	if in.Markdown == "" || len(in.Markdown) > MaxAnalysisBytes || !utf8.ValidString(in.Markdown) {
		return in, invalid(fmt.Sprintf("markdown is 1 to %d bytes of UTF-8", MaxAnalysisBytes))
	}
	if len(in.Suggestions) > MaxAnalysisSuggestions {
		return in, invalid(fmt.Sprintf("at most %d suggestions", MaxAnalysisSuggestions))
	}
	seen := map[string]bool{}
	var kept []string
	for _, g := range in.Suggestions {
		g = strings.TrimSpace(g)
		if n := utf8.RuneCountInString(g); n == 0 || n > maxSuggestionRunes || !utf8.ValidString(g) {
			return in, invalid(fmt.Sprintf("a suggestion is 1 to %d characters", maxSuggestionRunes))
		}
		if k := suggestionKey(g); !seen[k] {
			seen[k] = true
			kept = append(kept, g)
		}
	}
	in.Suggestions = kept
	return in, nil
}

// suggestionKey is what two suggestions are the same by: their words,
// without case or punctuation.
func suggestionKey(text string) string {
	return strings.Join(strings.FieldsFunc(strings.ToLower(text), func(r rune) bool {
		return !(r == '%' || r >= '0' && r <= '9' || r > 127 || r >= 'a' && r <= 'z')
	}), " ")
}

// AnalysisTitle is the title of an analysis document.
func AnalysisTitle(board, kind string, start time.Time) string {
	if kind == "week" {
		return fmt.Sprintf("%s · Tuần %s–%s", board, start.Format("02/01"), start.AddDate(0, 0, 6).Format("02/01/2006"))
	}
	return fmt.Sprintf("%s · Tháng %s", board, start.Format("01/2006"))
}

// PostAnalysis stores an analysis of a board of the owner.
func (s *Service) PostAnalysis(ctx context.Context, owner int64, in AnalysisInput) (AnalysisStored, error) {
	in, err := in.clean(s.now())
	if err != nil {
		return AnalysisStored{}, err
	}
	var out AnalysisStored
	var board string
	var toChat bool
	err = s.inBoard(ctx, owner, in.BoardID, true, func(tx pgx.Tx) error {
		set, err := loadBoardSettings(ctx, tx, in.BoardID)
		if err != nil {
			return err
		}
		toChat = set.AnalysisToChat
		if err := tx.QueryRow(ctx, `SELECT name FROM metrics.boards WHERE id = $1`, in.BoardID).Scan(&board); err != nil {
			return fmt.Errorf("metrics: board: %w", err)
		}
		var docID string
		var updated time.Time
		err = tx.QueryRow(ctx, `
			SELECT id, coalesce(kb_document_id::text, ''), updated_at FROM metrics.analyses WHERE board_id = $1 AND kind = $2 AND period_start = $3::date`,
			in.BoardID, in.Kind, in.PeriodStart.Format(time.DateOnly)).Scan(&out.ID, &docID, &updated)
		exists := err == nil
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("metrics: load analysis: %w", err)
		}
		if exists && (set.AnalysisRequestedAt == nil || !set.AnalysisRequestedAt.After(updated)) {
			out.KBDocumentID = docID
			return nil // one analysis per board, kind and period
		}
		// Only sources of this board; a suggestion dismissed before is never stored again.
		var used []int64
		if err := tx.QueryRow(ctx, `SELECT coalesce(array_agg(id ORDER BY id), '{}') FROM metrics.sources WHERE board_id = $1 AND id = ANY($2)`,
			in.BoardID, in.SourcesUsed).Scan(&used); err != nil {
			return fmt.Errorf("metrics: sources used: %w", err)
		}
		rows, err := tx.Query(ctx, `
			SELECT g.text FROM metrics.suggestions g JOIN metrics.analyses a ON a.id = g.analysis_id WHERE a.board_id = $1 AND g.status = 'dismissed'`, in.BoardID)
		if err != nil {
			return fmt.Errorf("metrics: dismissed suggestions: %w", err)
		}
		dismissed, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return fmt.Errorf("metrics: dismissed suggestions: %w", err)
		}
		gone := map[string]bool{}
		for _, d := range dismissed {
			gone[suggestionKey(d)] = true
		}
		if s.docs != nil {
			if docID, err = s.docs.SaveMetricsAnalysis(ctx, owner, board, AnalysisTitle(board, in.Kind, in.PeriodStart), in.Markdown, docID); err != nil {
				return fmt.Errorf("metrics: save analysis document: %w", err)
			}
		}
		var doc *string
		if docID != "" {
			doc = &docID
		}
		if exists {
			if _, err := tx.Exec(ctx, `
				UPDATE metrics.analyses SET kb_document_id = $2::uuid, sources_used = $3, needs_review = $4, updated_at = $5 WHERE id = $1`,
				out.ID, doc, used, in.NeedsReview, s.now()); err != nil {
				return fmt.Errorf("metrics: replace analysis: %w", err)
			}
			// The owner's watching and dismissed ones stay; the new ones of the replaced run go.
			if _, err := tx.Exec(ctx, `DELETE FROM metrics.suggestions WHERE analysis_id = $1 AND status = 'new'`, out.ID); err != nil {
				return fmt.Errorf("metrics: replace suggestions: %w", err)
			}
		} else if err := tx.QueryRow(ctx, `
			INSERT INTO metrics.analyses (board_id, kind, period_start, kb_document_id, sources_used, needs_review, created_at, updated_at)
			VALUES ($1, $2, $3::date, $4::uuid, $5, $6, $7, $7)
			RETURNING id`, in.BoardID, in.Kind, in.PeriodStart.Format(time.DateOnly), doc, used, in.NeedsReview, s.now()).Scan(&out.ID); err != nil {
			return fmt.Errorf("metrics: store analysis: %w", err)
		}
		rows, err = tx.Query(ctx, `SELECT text FROM metrics.suggestions WHERE analysis_id = $1`, out.ID)
		if err != nil {
			return fmt.Errorf("metrics: suggestions: %w", err)
		}
		kept, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return fmt.Errorf("metrics: suggestions: %w", err)
		}
		for _, k := range kept {
			gone[suggestionKey(k)] = true
		}
		for _, g := range in.Suggestions {
			if gone[suggestionKey(g)] {
				continue
			}
			if _, err := tx.Exec(ctx, `INSERT INTO metrics.suggestions (analysis_id, text) VALUES ($1, $2)`, out.ID, g); err != nil {
				return fmt.Errorf("metrics: store suggestion: %w", err)
			}
		}
		out.Stored, out.KBDocumentID = true, docID
		return nil
	})
	if err != nil || !out.Stored {
		return out, err
	}
	if toChat && s.chat != nil {
		if err := s.chat.NotifyMetricsAnalysis(ctx, owner, analysisMessage(board, in, out.KBDocumentID != "")); err != nil && s.logger != nil {
			// Stored all the same: the message is a convenience.
			s.logger.Warn("metric analysis message not sent", "board_id", in.BoardID, "err", err)
		}
	}
	return out, nil
}

// analysisMessage is the Assistant's message of a stored analysis: its
// title, the start of the text, and where the whole is.
func analysisMessage(board string, in AnalysisInput, docSaved bool) string {
	title := AnalysisTitle(board, in.Kind, in.PeriodStart)
	text := in.Markdown
	if utf8.RuneCountInString(text) > analysisChatRunes {
		text = string([]rune(text)[:analysisChatRunes]) + "…"
	}
	var b strings.Builder
	b.WriteString("Phân tích " + title + "\n\n")
	if in.NeedsReview {
		b.WriteString("⚠️ Cần xem: có con số không khớp số liệu đã đọc.\n\n")
	}
	b.WriteString(text)
	if docSaved {
		b.WriteString("\n\nBản đầy đủ trong Knowledge, bộ sưu tập «" + board + "».")
	}
	return b.String()
}
