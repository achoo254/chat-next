package replyassist

import (
	"context"
	"fmt"

	appv1 "app.local/server/gen/app/v1"
	"github.com/jackc/pgx/v5"
)

// maxVoiceExamples bounds the earlier drafts handed to a run.
const maxVoiceExamples = 10

// inboxLevels maps chat_members.inbox_level to the wire.
var inboxLevels = map[string]appv1.InboxLevel{
	"now":   appv1.InboxLevel_INBOX_LEVEL_NOW,
	"later": appv1.InboxLevel_INBOX_LEVEL_LATER,
	"info":  appv1.InboxLevel_INBOX_LEVEL_INFO,
}

// Begin is a checked BeginChatAnalysis of a machine of owner.
type Begin struct {
	MachineID int64
	ChatID    int64
	Deep      bool
	// NameMarks: the machine knows name marks, people and closed items.
	NameMarks bool
	// Spans: the machine reads the spans of the run (planReading).
	Spans bool
}

// BeginChatAnalysis starts a run: it applies the machine and chat rules and
// the day's caps, counts the run and returns what the machine needs.
func (s *Service) BeginChatAnalysis(ctx context.Context, owner int64, b Begin) (*appv1.BeginChatAnalysisResponse, error) {
	if b.ChatID <= 0 {
		return nil, invalid("chat_id is required")
	}
	var out *appv1.BeginChatAnalysisResponse
	err := s.inTx(ctx, owner, func(tx pgx.Tx) error {
		// Locked: hiding, leaving or clearing the chat forgets what its runs
		// were handed, before this run begins or after.
		c, err := s.lockedEligibleChat(ctx, tx, owner, b.ChatID)
		if err != nil {
			return err
		}
		day := s.today()
		u, err := loadUsage(ctx, tx, owner, day)
		if err != nil {
			return err
		}
		if u.runsLeft() == 0 {
			return ErrCapReached
		}
		state, err := loadReadState(ctx, tx, owner, c.ID)
		if err != nil {
			return err
		}
		read, err := s.planReading(ctx, tx, owner, c, state, b.Spans)
		if err != nil {
			return err
		}
		fresh, older := read.seqs(state)
		seqs, err := waitingIn(ctx, tx, owner, c, fresh)
		if err != nil {
			return err
		}
		caughtUp, err := waitingIn(ctx, tx, owner, c, older)
		if err != nil {
			return err
		}
		texts, err := s.textsForAI(ctx, tx, owner, c, b.NameMarks, read.Messages)
		if err != nil {
			return err
		}
		texts.handed.Through, texts.handed.Left = &c.LastSeq, read.Left
		voice, err := voiceExamples(ctx, tx, owner)
		if err != nil {
			return err
		}
		boss, err := bossWaits(ctx, tx, owner, c.ID, seqs)
		if err != nil {
			return err
		}
		settings, err := loadEffective(ctx, tx, owner, c)
		if err != nil {
			return err
		}
		strong := b.Deep || settings.Model == "opus" || (settings.Model == "auto" && (boss || c.InboxLevel == "now"))
		opus := strong && u.opusLeft() > 0
		if _, err := tx.Exec(ctx, `
			DELETE FROM reply_analysis_runs WHERE owner_id = $1 AND day < $2::date - 8`, owner, day); err != nil {
			return fmt.Errorf("replyassist: prune runs: %w", err)
		}
		var runID int64
		if err := tx.QueryRow(ctx, `
			INSERT INTO reply_analysis_runs (owner_id, chat_id, machine_id, day, visible_from_seq, opus, deep, has_context)
			VALUES ($1, $2, $3, $4, $5, $6, $7, true) RETURNING id`, owner, c.ID, b.MachineID, day, c.VisibleFrom, opus, b.Deep).Scan(&runID); err != nil {
			return fmt.Errorf("replyassist: begin run: %w", err)
		}
		if err := keepHanded(ctx, tx, owner, c.ID, runID, texts.handed); err != nil {
			return err
		}
		u.Runs++
		if opus {
			u.OpusRuns++
		}
		out = &appv1.BeginChatAnalysisResponse{
			RunId: runID, FromSeq: state.Through, ThroughSeq: c.LastSeq, PendingSeqs: seqs, Private: c.Private, PeerUserId: c.PeerID,
			Profiles: contactProfiles(texts.profiles), OpenItems: openItems(texts.items), VoiceExamples: voice, InboxLevel: inboxLevels[c.InboxLevel], Opus: opus,
			RunsLeft: u.runsLeft(), OpusRunsLeft: u.opusLeft(), Instructions: settings.Instructions,
			NameMarks: texts.handed.Marks, NameMarksKey: texts.handed.Key, People: texts.people, ClosedItems: openItems(texts.closed),
			UnreadAfterSeq: read.Left.After, UnreadBeforeSeq: read.Left.Before,
			WasUnreadAfterSeq: state.Unread.After, WasUnreadBeforeSeq: state.Unread.Before,
			CaughtUpSeqs: caughtUp,
		}
		if b.Spans {
			out.Spans = read.Spans
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// bossWaits reports whether a waiting message is from a person owner keeps
// as their boss.
func bossWaits(ctx context.Context, q querier, owner, chatID int64, seqs []int64) (bool, error) {
	if len(seqs) == 0 {
		return false, nil
	}
	var boss bool
	err := q.QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM messages msg JOIN contact_profiles p ON p.owner_id = $1 AND p.user_id = msg.from_id
			WHERE msg.chat_id = $2 AND msg.seq = ANY($3) AND p.role = 'boss')`, owner, chatID, seqs).Scan(&boss)
	if err != nil {
		return false, fmt.Errorf("replyassist: boss waits: %w", err)
	}
	return boss, nil
}

// voiceExamples lists owner's recent drafts with what they sent, as they
// were or lightly edited (a heavy edit may be another message), from chats they are in and did not hide from AI, newest first.
func voiceExamples(ctx context.Context, q querier, owner int64) ([]*appv1.VoiceExample, error) {
	rows, err := q.Query(ctx, `
		SELECT o.draft_text, msg.text FROM reply_draft_outcomes o
		JOIN messages msg ON msg.chat_id = o.chat_id AND msg.seq = o.sent_seq AND msg.from_id = o.owner_id AND msg.deleted_at IS NULL
		JOIN chat_members m ON m.chat_id = o.chat_id AND m.user_id = o.owner_id AND m.left_at IS NULL AND NOT m.hidden_from_ai
		WHERE o.owner_id = $1 AND o.outcome IN ('sent', 'edited') AND o.edit_ratio <= $3 AND o.draft_text <> '' AND msg.text <> ''
		ORDER BY o.created_at DESC, o.id DESC LIMIT $2`, owner, maxVoiceExamples, lightEdit)
	if err != nil {
		return nil, fmt.Errorf("replyassist: voice examples: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*appv1.VoiceExample, error) {
		var v appv1.VoiceExample
		err := row.Scan(&v.Draft, &v.Sent)
		return &v, err
	})
	if err != nil {
		return nil, fmt.Errorf("replyassist: voice examples: %w", err)
	}
	return out, nil
}
