package replyassist

import (
	"context"
	"errors"
	"fmt"
	"math"

	appv1 "app.local/server/gen/app/v1"
	"github.com/jackc/pgx/v5"
)

// lightEdit: an edited draft with at most this edit ratio counts as a
// light edit.
const lightEdit = 0.3

// RecordDraftOutcome keeps what owner did with a draft of an analysis.
func (s *Service) RecordDraftOutcome(ctx context.Context, owner int64, m *appv1.RecordDraftOutcomeRequest) error {
	outcome, ok := outcomeNames[m.GetOutcome()]
	if !ok {
		return invalid("outcome must be SENT, EDITED or DISCARDED")
	}
	if m.GetDraftIndex() < 0 || m.GetDraftIndex() > 2 {
		return invalid("draft_index must be 0 to 2")
	}
	ratio := float64(m.GetEditRatio())
	draft, sentSeq := "", int64(0)
	if outcome != "discarded" {
		if math.IsNaN(ratio) || ratio < 0 || ratio > 1 {
			return invalid("edit_ratio must be 0 to 1")
		}
		if outcome == "sent" {
			ratio = 0
		}
		if draft, ok = cleanText(m.GetDraftText(), maxDraftText, true); !ok {
			return invalid("draft_text must be up to 4000 characters")
		}
		if sentSeq = m.GetSentSeq(); sentSeq <= 0 {
			return invalid("sent_seq is required for a sent draft")
		}
	} else {
		ratio = 0
	}
	var chatID int64
	err := s.inTx(ctx, owner, func(tx pgx.Tx) error {
		var err error
		chatID, err = lockAnalysis(ctx, tx, owner, m.GetAnalysisId())
		if err != nil {
			return err
		}
		if sentSeq > 0 {
			var mine bool
			if err := tx.QueryRow(ctx, `
				SELECT EXISTS (SELECT 1 FROM messages WHERE chat_id = $1 AND seq = $2 AND from_id = $3)`,
				chatID, sentSeq, owner).Scan(&mine); err != nil {
				return fmt.Errorf("replyassist: load sent message: %w", err)
			}
			if !mine {
				return invalid("sent_seq must be a message the user sent in the analysed chat")
			}
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO reply_draft_outcomes (owner_id, chat_id, analysis_id, draft_index, outcome, edit_ratio, draft_text, sent_seq)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
			ON CONFLICT (analysis_id, draft_index) DO UPDATE SET outcome = excluded.outcome, edit_ratio = excluded.edit_ratio,
				draft_text = excluded.draft_text, sent_seq = excluded.sent_seq, created_at = now()`,
			owner, chatID, m.GetAnalysisId(), m.GetDraftIndex(), outcome, ratio, draft, sentSeq); err != nil {
			return fmt.Errorf("replyassist: record draft outcome: %w", err)
		}
		return nil
	})
	if err != nil {
		return err
	}
	// Every device of the owner shows which draft was sent.
	if outcome != "discarded" {
		s.analysisChanged(ctx, owner, chatID)
	}
	return nil
}

// sentDrafts lists the drafts of an analysis the owner sent.
func sentDrafts(ctx context.Context, q querier, owner, analysisID int64) ([]*appv1.SentDraft, error) {
	rows, err := q.Query(ctx, `
		SELECT draft_index, outcome FROM reply_draft_outcomes
		WHERE owner_id = $1 AND analysis_id = $2 AND outcome IN ('sent', 'edited') ORDER BY draft_index`, owner, analysisID)
	if err != nil {
		return nil, fmt.Errorf("replyassist: sent drafts: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*appv1.SentDraft, error) {
		var d appv1.SentDraft
		var outcome string
		err := row.Scan(&d.DraftIndex, &outcome)
		d.Outcome = reverse(outcomeNames, outcome)
		return &d, err
	})
	if err != nil {
		return nil, fmt.Errorf("replyassist: sent drafts: %w", err)
	}
	return out, nil
}

// lockAnalysis returns the chat of owner's analysis, with the chat, the
// owner's member row and then the analysis held until the transaction
// ends, in the order hiding, leaving or clearing the chat takes them (it
// forgets both the analysis and its outcomes). ErrAnalysisNotFound once it
// is gone.
func lockAnalysis(ctx context.Context, tx pgx.Tx, owner, analysisID int64) (int64, error) {
	var chatID int64
	load := func(sql string) error {
		err := tx.QueryRow(ctx, sql, analysisID, owner).Scan(&chatID)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrAnalysisNotFound
		}
		if err != nil {
			return fmt.Errorf("replyassist: load analysis: %w", err)
		}
		return nil
	}
	if err := load(`SELECT chat_id FROM chat_reply_analyses WHERE id = $1 AND owner_id = $2`); err != nil {
		return 0, err
	}
	if err := lockChat(ctx, tx, chatID); err != nil {
		return 0, err
	}
	for _, sql := range []string{
		`SELECT m.chat_id FROM chat_members m JOIN chat_reply_analyses a ON a.chat_id = m.chat_id AND a.owner_id = m.user_id
			WHERE a.id = $1 AND m.user_id = $2 AND m.left_at IS NULL AND NOT m.hidden_from_ai FOR SHARE OF m`,
		`SELECT chat_id FROM chat_reply_analyses WHERE id = $1 AND owner_id = $2 FOR KEY SHARE`,
	} {
		if err := load(sql); err != nil {
			return 0, err
		}
	}
	return chatID, nil
}

// GetReplyStats counts how owner used the drafts of the last 7 days.
func (s *Service) GetReplyStats(ctx context.Context, owner int64) (*appv1.GetReplyStatsResponse, error) {
	var out appv1.GetReplyStatsResponse
	err := s.pool.QueryRow(ctx, `
		SELECT
			count(*) FILTER (WHERE outcome = 'sent'),
			count(*) FILTER (WHERE outcome = 'edited' AND edit_ratio <= $2),
			count(*) FILTER (WHERE outcome = 'edited' AND edit_ratio > $2),
			count(*) FILTER (WHERE outcome = 'discarded'),
			(SELECT count(*) FROM reply_analysis_runs WHERE owner_id = $1 AND created_at > now() - interval '7 days')
		FROM reply_draft_outcomes WHERE owner_id = $1 AND created_at > now() - interval '7 days'`,
		owner, lightEdit).Scan(&out.Sent, &out.EditedLight, &out.EditedHeavy, &out.Discarded, &out.Runs)
	if err != nil {
		return nil, fmt.Errorf("replyassist: reply stats: %w", err)
	}
	return &out, nil
}
