package replyassist

import (
	"context"
	"errors"
	"fmt"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"github.com/jackc/pgx/v5"
)

// keptAnalyses is how many analyses of a chat are kept.
const keptAnalyses = 5

// latestAnalysis reads the newest analysis of a chat; nil when none.
func latestAnalysis(ctx context.Context, q querier, owner, chatID int64) (*appv1.ChatAnalysis, error) {
	var a appv1.ChatAnalysis
	var created time.Time
	err := q.QueryRow(ctx, `
		SELECT id, chat_id, through_seq, deep, model, machine_id, result::text, duration_ms, created_at
		FROM chat_reply_analyses WHERE owner_id = $1 AND chat_id = $2 ORDER BY through_seq DESC, id DESC LIMIT 1`,
		owner, chatID).Scan(&a.Id, &a.ChatId, &a.ThroughSeq, &a.Deep, &a.Model, &a.MachineId, &a.ResultJson, &a.DurationMs, &created)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("replyassist: latest analysis: %w", err)
	}
	a.CreatedAt = created.Unix()
	return &a, nil
}

// GetChatAnalysis is what the owner's device shows when it opens a chat.
func (s *Service) GetChatAnalysis(ctx context.Context, owner, chatID int64) (*appv1.GetChatAnalysisResponse, error) {
	var out *appv1.GetChatAnalysisResponse
	err := pgx.BeginTxFunc(ctx, s.pool, pgx.TxOptions{AccessMode: pgx.ReadOnly, IsoLevel: pgx.RepeatableRead}, func(tx pgx.Tx) error {
		c, err := s.eligibleChat(ctx, tx, owner, chatID)
		if err != nil {
			return err
		}
		analysis, err := latestAnalysis(ctx, tx, owner, chatID)
		if err != nil {
			return err
		}
		var after int64
		if analysis != nil {
			after = analysis.GetThroughSeq()
		}
		seqs, err := pendingSeqs(ctx, tx, owner, c, after)
		if err != nil {
			return err
		}
		profiles, items, err := chatProfiles(ctx, tx, owner, chatID)
		if err != nil {
			return err
		}
		u, err := loadUsage(ctx, tx, owner, s.today())
		if err != nil {
			return err
		}
		out = &appv1.GetChatAnalysisResponse{
			Analysis: analysis, Profiles: profiles, OpenItems: items, Pending: len(seqs) > 0, PendingSeqs: seqs,
			RunsLeft: u.runsLeft(), OpusRunsLeft: u.opusLeft(),
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// PutResult is a checked PutChatAnalysisRequest of a machine.
type PutResult struct {
	MachineID int64
	Request   *appv1.PutChatAnalysisRequest
}

// PutChatAnalysis stores the result of a run; stored is false when a stored
// analysis read as far already. The run ends either way.
func (s *Service) PutChatAnalysis(ctx context.Context, owner int64, r PutResult) (*appv1.PutChatAnalysisResponse, error) {
	m := r.Request
	if err := checkPut(m); err != nil {
		return nil, err
	}
	out := &appv1.PutChatAnalysisResponse{}
	var touched []int64
	err := s.inTx(ctx, owner, func(tx pgx.Tx) error {
		out, touched = &appv1.PutChatAnalysisResponse{}, nil
		var deep bool
		err := tx.QueryRow(ctx, `
			UPDATE reply_analysis_runs SET finished_at = now()
			WHERE id = $1 AND owner_id = $2 AND machine_id = $3 AND chat_id = $4 AND finished_at IS NULL
				AND created_at > now() - interval '15 minutes'
			RETURNING deep`, m.GetRunId(), owner, r.MachineID, m.GetChatId()).Scan(&deep)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrRunNotFound
		}
		if err != nil {
			return fmt.Errorf("replyassist: finish run: %w", err)
		}
		c, err := s.eligibleChat(ctx, tx, owner, m.GetChatId())
		if err != nil {
			return err
		}
		if m.GetThroughSeq() > c.LastSeq {
			return invalid("through_seq is past the chat's newest message")
		}
		latest, err := latestThroughSeq(ctx, tx, owner, c.ID)
		if err != nil {
			return err
		}
		if m.GetThroughSeq() <= latest {
			// An older run that finished late: dropped, the run still ends.
			return nil
		}
		if err := tx.QueryRow(ctx, `
			INSERT INTO chat_reply_analyses (owner_id, chat_id, through_seq, deep, model, machine_id, result, duration_ms)
			VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8) RETURNING id`,
			owner, c.ID, m.GetThroughSeq(), deep, m.GetModel(), r.MachineID, m.GetResultJson(), m.GetDurationMs()).Scan(&out.AnalysisId); err != nil {
			return fmt.Errorf("replyassist: store analysis: %w", err)
		}
		out.Stored = true
		if _, err := tx.Exec(ctx, `
			DELETE FROM chat_reply_analyses WHERE owner_id = $1 AND chat_id = $2 AND id NOT IN (
				SELECT id FROM chat_reply_analyses WHERE owner_id = $1 AND chat_id = $2 ORDER BY through_seq DESC, id DESC LIMIT $3)`,
			owner, c.ID, keptAnalyses); err != nil {
			return fmt.Errorf("replyassist: prune analyses: %w", err)
		}
		touched, err = applyFindings(ctx, tx, owner, c.ID, out.GetAnalysisId(), m)
		return err
	})
	if err != nil {
		return nil, err
	}
	if out.GetStored() {
		s.analysisChanged(ctx, owner, m.GetChatId())
		for _, id := range touched {
			s.profileChanged(ctx, owner, id)
		}
	}
	return out, nil
}
