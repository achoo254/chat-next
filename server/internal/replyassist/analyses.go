package replyassist

import (
	"context"
	"errors"
	"fmt"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/namemarks"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// keptAnalyses is how many analyses of a chat are kept.
const keptAnalyses = 5

// maxItemsShown bounds the open items of a response with a chat's profiles.
const maxItemsShown = 50

// storedAnalysis is an analysis with what never leaves the server.
type storedAnalysis struct {
	*appv1.ChatAnalysis
	// marks: the result holds name marks.
	marks bool
	// unread is what the analyses up to it left unread.
	unread unread
}

// latestAnalysis reads the newest analysis of a chat; nil when none.
func latestAnalysis(ctx context.Context, q querier, owner, chatID int64) (*storedAnalysis, error) {
	var a appv1.ChatAnalysis
	stored := storedAnalysis{ChatAnalysis: &a}
	var created time.Time
	err := q.QueryRow(ctx, `
		SELECT id, chat_id, through_seq, deep, model, machine_id, result::text, duration_ms, created_at, name_marks, unread_after_seq, unread_before_seq
		FROM chat_reply_analyses WHERE owner_id = $1 AND chat_id = $2 ORDER BY through_seq DESC, id DESC LIMIT 1`,
		owner, chatID).Scan(&a.Id, &a.ChatId, &a.ThroughSeq, &a.Deep, &a.Model, &a.MachineId, &a.ResultJson, &a.DurationMs, &created, &stored.marks,
		&stored.unread.After, &stored.unread.Before)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("replyassist: latest analysis: %w", err)
	}
	a.CreatedAt = created.Unix()
	return &stored, nil
}

// GetChatAnalysis is what the owner's device shows when it opens a chat.
func (s *Service) GetChatAnalysis(ctx context.Context, owner, chatID int64) (*appv1.GetChatAnalysisResponse, error) {
	var out *appv1.GetChatAnalysisResponse
	err := pgx.BeginTxFunc(ctx, s.pool, readOnly, func(tx pgx.Tx) error {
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
		profiles, err := chatProfiles(ctx, tx, owner, chatID)
		if err != nil {
			return err
		}
		items, err := profileItems(ctx, tx, owner, profiles, maxItemsShown)
		if err != nil {
			return err
		}
		access, err := s.accessForAI(ctx, tx, owner, chatID, profiles, nil)
		if err != nil {
			return err
		}
		if _, err := s.showNames(ctx, tx, owner, profiles, items, analysis); err != nil {
			return err
		}
		u, err := loadUsage(ctx, tx, owner, s.today())
		if err != nil {
			return err
		}
		settings, err := loadEffective(ctx, tx, owner, c)
		if err != nil {
			return err
		}
		sender, err := newestSender(ctx, tx, c.ID, seqs)
		if err != nil {
			return err
		}
		out = &appv1.GetChatAnalysisResponse{
			Profiles: contactProfiles(profiles), OpenItems: openItems(items), Pending: len(seqs) > 0, PendingSeqs: seqs,
			RunsLeft: u.runsLeft(), OpusRunsLeft: u.opusLeft(), Trigger: triggers[settings.Trigger],
			NewestPendingFromId: sender, WithheldSummaryUserIds: access.withheldSummaries(profiles),
		}
		if analysis != nil {
			out.Analysis = analysis.ChatAnalysis
			if out.Unread, err = unreadMessages(ctx, tx, owner, c, analysis.unread); err != nil {
				return err
			}
			if out.SentDrafts, err = sentDrafts(ctx, tx, owner, analysis.GetId()); err != nil {
				return err
			}
			if out.OwnerWroteSince, err = ownerWroteAfter(ctx, tx, owner, c, analysis.GetThroughSeq()); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// newestSender is who sent the newest of seqs (oldest first); 0 without one.
func newestSender(ctx context.Context, q querier, chatID int64, seqs []int64) (int64, error) {
	if len(seqs) == 0 {
		return 0, nil
	}
	var from int64
	if err := q.QueryRow(ctx, `SELECT from_id FROM messages WHERE chat_id = $1 AND seq = $2`,
		chatID, seqs[len(seqs)-1]).Scan(&from); err != nil {
		return 0, fmt.Errorf("replyassist: newest pending sender: %w", err)
	}
	return from, nil
}

// PutResult is a checked PutChatAnalysisRequest of a machine.
type PutResult struct {
	MachineID int64
	Request   *appv1.PutChatAnalysisRequest
}

// PutChatAnalysis stores the result of a run; stored is false when it is
// superseded (see superseded) or the owner cleared the history since the run
// began. The run ends either way, and when the result is refused for good;
// any other error leaves it open for another try.
func (s *Service) PutChatAnalysis(ctx context.Context, owner int64, r PutResult) (*appv1.PutChatAnalysisResponse, error) {
	out, touched, err := s.storeResult(ctx, owner, r)
	if err != nil {
		if refusedForGood(err) {
			s.finishRefused(ctx, owner, r)
		}
		return nil, err
	}
	if out.GetStored() {
		s.analysisChanged(ctx, owner, r.Request.GetChatId())
		for _, id := range touched {
			s.profileChanged(ctx, owner, id)
		}
	}
	return out, nil
}

// storeResult is PutChatAnalysis in its transaction; it also returns the
// people whose profile or items changed.
func (s *Service) storeResult(ctx context.Context, owner int64, r PutResult) (*appv1.PutChatAnalysisResponse, []int64, error) {
	m := r.Request
	if err := checkPut(m); err != nil {
		return nil, nil, err
	}
	out := &appv1.PutChatAnalysisResponse{}
	var touched []int64
	err := s.inTx(ctx, owner, func(tx pgx.Tx) error {
		out, touched = &appv1.PutChatAnalysisResponse{}, nil
		// The chat before the run: hiding it locks it, then forgets what its
		// runs were handed.
		c, err := s.lockedEligibleChat(ctx, tx, owner, m.GetChatId())
		if err != nil {
			return err
		}
		var deep, hasContext bool
		var began time.Time
		var visibleFrom int64
		err = tx.QueryRow(ctx, `
			SELECT deep, created_at, visible_from_seq, has_context FROM reply_analysis_runs
			WHERE id = $1 AND owner_id = $2 AND machine_id = $3 AND chat_id = $4 AND finished_at IS NULL
				AND created_at > now() - interval '15 minutes' FOR UPDATE`,
			m.GetRunId(), owner, r.MachineID, m.GetChatId()).Scan(&deep, &began, &visibleFrom, &hasContext)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrRunNotFound
		}
		if err != nil {
			return fmt.Errorf("replyassist: load run: %w", err)
		}
		if m.GetThroughSeq() > c.LastSeq {
			return invalid("through_seq is past the chat's newest message")
		}
		// Clearing the history also removed what the run was handed: that is
		// no error, the result is dropped.
		cleared := c.VisibleFrom > visibleFrom
		// Nothing of a run the previous binary began: its result brings the
		// analysis only.
		var given handed
		if hasContext && !cleared {
			// Read before the run is finished, which removes it.
			if given, err = loadHanded(ctx, tx, m.GetRunId()); err != nil {
				return err
			}
		}
		if given.Through != nil && m.GetThroughSeq() > *given.Through {
			return invalid("through_seq is past what the run was given to read")
		}
		if _, err := tx.Exec(ctx, `UPDATE reply_analysis_runs SET finished_at = now() WHERE id = $1`, m.GetRunId()); err != nil {
			return fmt.Errorf("replyassist: finish run: %w", err)
		}
		if cleared {
			return nil
		}
		old, err := superseded(ctx, tx, owner, m, deep, began)
		if err != nil || old {
			return err
		}
		left := given.Left
		if given.Through == nil {
			state, err := loadReadState(ctx, tx, owner, c.ID)
			if err != nil {
				return err
			}
			left = state.leftByUnknown(m.GetThroughSeq())
		}
		result := m.GetResultJson()
		if given.Marks {
			stored, err := given.run(owner).StoreResult([]byte(result))
			if errors.Is(err, namemarks.ErrMarkSent) {
				return invalid("a draft or a repository prompt holds a name mark")
			}
			if err != nil {
				return invalid("result_json cannot be stored: " + err.Error())
			}
			if len(stored) > maxResultBytes {
				return invalid("result_json is larger than 64 KiB once its name marks are stored")
			}
			result = string(stored)
		}
		if err := tx.QueryRow(ctx, `
			INSERT INTO chat_reply_analyses (owner_id, chat_id, through_seq, deep, model, machine_id, result, duration_ms, name_marks,
				unread_after_seq, unread_before_seq)
			VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11) RETURNING id`,
			owner, c.ID, m.GetThroughSeq(), deep, m.GetModel(), r.MachineID, result, m.GetDurationMs(), given.Marks,
			left.After, left.Before).Scan(&out.AnalysisId); err != nil {
			if rejectedJSON(err) {
				return invalid("result_json cannot be stored: too large, or a text or number the database refuses")
			}
			return fmt.Errorf("replyassist: store analysis: %w", err)
		}
		out.Stored = true
		if _, err := tx.Exec(ctx, `
			DELETE FROM chat_reply_analyses WHERE owner_id = $1 AND chat_id = $2 AND id NOT IN (
				SELECT id FROM chat_reply_analyses WHERE owner_id = $1 AND chat_id = $2 ORDER BY through_seq DESC, id DESC LIMIT $3)`,
			owner, c.ID, keptAnalyses); err != nil {
			return fmt.Errorf("replyassist: prune analyses: %w", err)
		}
		touched, err = s.applyFindings(ctx, tx, owner, c, out.GetAnalysisId(), given, m)
		return err
	})
	if err != nil {
		return nil, nil, err
	}
	return out, touched, nil
}

// superseded reports whether a stored analysis makes this result old: it
// read further, or as far, was stored after this run began and is at least
// as deep. A run asked again with no new message replaces the stored one,
// while an older run that finishes late does not.
func superseded(ctx context.Context, q querier, owner int64, m *appv1.PutChatAnalysisRequest, deep bool, began time.Time) (bool, error) {
	var old bool
	err := q.QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM chat_reply_analyses WHERE owner_id = $1 AND chat_id = $2
			AND (through_seq > $3 OR through_seq = $3 AND created_at > $4 AND (deep OR NOT $5)))`,
		owner, m.GetChatId(), m.GetThroughSeq(), began, deep).Scan(&old)
	if err != nil {
		return false, fmt.Errorf("replyassist: newer analysis: %w", err)
	}
	return old, nil
}

// rejectedJSON reports that the database refused a result that is valid
// JSON for Go: a NUL or a lone surrogate in a text, a number out of range,
// or a size over the check (jsonb writes spaces of its own).
func rejectedJSON(err error) bool {
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) {
		return false
	}
	switch pgErr.Code {
	case "22P02", "22P05", "22003", "23514":
		return true
	}
	return false
}
