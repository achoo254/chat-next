package replyassist

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

// maxPendingSeqs bounds the waiting messages handed out (the newest ones).
const maxPendingSeqs = 60

// chatInfo is what the rules read of a chat the owner may have analysed.
type chatInfo struct {
	ID      int64
	LastSeq int64
	Private bool
	// PeerID is the other person of a private chat (0 otherwise).
	PeerID int64
	// InboxLevel is the owner's chat_members.inbox_level.
	InboxLevel string
	// Floor: the owner sees no message at or below it.
	Floor int64
	// VisibleFrom is the owner's chat_members.visible_from_seq: it grows when
	// they clear the history.
	VisibleFrom int64
}

// eligibleChat applies the chat rules for owner: an active member, the chat
// synced with Telegram by the owner's own bridge account, not hidden from
// AI. ErrChatNotFound, ErrNotTelegram or ErrHidden otherwise. See
// lockedEligibleChat for a caller that writes.
func (s *Service) eligibleChat(ctx context.Context, q querier, owner, chatID int64) (chatInfo, error) {
	return s.loadEligibleChat(ctx, q, owner, chatID, "")
}

// lockedEligibleChat is eligibleChat holding the owner's member row until
// the transaction ends: hiding, leaving or clearing the chat (which forget
// its analyses) commits before this reads or after the caller's writes.
func (s *Service) lockedEligibleChat(ctx context.Context, tx pgx.Tx, owner, chatID int64) (chatInfo, error) {
	if err := lockChat(ctx, tx, chatID); err != nil {
		return chatInfo{}, err
	}
	return s.loadEligibleChat(ctx, tx, owner, chatID, " FOR SHARE OF m")
}

// lockChat takes the chat row in the mode the foreign keys of this package's
// rows take it, before any member row: package chat locks the chat first
// too, and the other order would deadlock with it. A statement of its own,
// so what is read next sees what a transaction waited for committed.
func lockChat(ctx context.Context, tx pgx.Tx, chatID int64) error {
	if _, err := tx.Exec(ctx, `SELECT 1 FROM chats WHERE id = $1 FOR KEY SHARE`, chatID); err != nil {
		return fmt.Errorf("replyassist: lock chat: %w", err)
	}
	return nil
}

func (s *Service) loadEligibleChat(ctx context.Context, q querier, owner, chatID int64, lock string) (chatInfo, error) {
	c := chatInfo{ID: chatID}
	var hidden, telegram bool
	err := q.QueryRow(ctx, `
		SELECT c.last_seq, c.type = 'private',
			coalesce(CASE WHEN p.user_low = $2 THEN p.user_high ELSE p.user_low END, 0),
			m.hidden_from_ai, m.inbox_level, greatest(m.joined_seq, m.visible_from_seq - 1), m.visible_from_seq,
			EXISTS (SELECT 1 FROM external_chats x JOIN external_accounts a ON a.id = x.account_id
				WHERE x.chat_id = c.id AND a.owner_id = $2 AND a.source = 'telegram')
		FROM chats c
		JOIN chat_members m ON m.chat_id = c.id AND m.user_id = $2 AND m.left_at IS NULL AND m.banned_at IS NULL
		LEFT JOIN private_chats p ON p.chat_id = c.id
		WHERE c.id = $1 AND c.tenant_id = $3 AND c.deleted_at IS NULL`+lock,
		chatID, owner, s.tenantID).Scan(&c.LastSeq, &c.Private, &c.PeerID, &hidden, &c.InboxLevel, &c.Floor, &c.VisibleFrom, &telegram)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return chatInfo{}, ErrChatNotFound
	case err != nil:
		return chatInfo{}, fmt.Errorf("replyassist: load chat: %w", err)
	case !telegram:
		return chatInfo{}, ErrNotTelegram
	case hidden:
		return chatInfo{}, ErrHidden
	}
	if !c.Private {
		c.PeerID = 0
	}
	return c, nil
}

// latestThroughSeq is the newest message the stored analyses of a chat
// read (0 for none).
func latestThroughSeq(ctx context.Context, q querier, owner, chatID int64) (int64, error) {
	var seq int64
	err := q.QueryRow(ctx, `
		SELECT coalesce(max(through_seq), 0) FROM chat_reply_analyses WHERE owner_id = $1 AND chat_id = $2`,
		owner, chatID).Scan(&seq)
	if err != nil {
		return 0, fmt.Errorf("replyassist: latest analysis: %w", err)
	}
	return seq, nil
}

// pendingSeqs lists the messages after `after` that wait for the owner's
// answer, oldest first (the newest maxPendingSeqs): in a private chat every
// message of the other person, in a group those that mention the owner or
// answer a message of theirs.
func pendingSeqs(ctx context.Context, q querier, owner int64, c chatInfo, after int64) ([]int64, error) {
	after = max(after, c.Floor)
	var rows pgx.Rows
	var err error
	if c.Private {
		rows, err = q.Query(ctx, `
			SELECT seq FROM messages
			WHERE chat_id = $1 AND seq > $2 AND from_id <> $3 AND deleted_at IS NULL
			ORDER BY seq DESC LIMIT $4`, c.ID, after, owner, maxPendingSeqs)
	} else {
		rows, err = q.Query(ctx, `
			SELECT seq FROM (
				SELECT mm.seq FROM message_mentions mm
				JOIN messages msg ON msg.chat_id = mm.chat_id AND msg.seq = mm.seq
				WHERE mm.user_id = $3 AND mm.chat_id = $1 AND mm.seq > $2 AND msg.from_id <> $3 AND msg.deleted_at IS NULL
				UNION
				SELECT msg.seq FROM messages msg
				JOIN messages orig ON orig.chat_id = msg.chat_id AND orig.seq = msg.reply_to_seq
				WHERE msg.chat_id = $1 AND msg.seq > $2 AND msg.reply_to_seq > 0 AND msg.from_id <> $3
					AND msg.deleted_at IS NULL AND orig.from_id = $3
			) waiting ORDER BY seq DESC LIMIT $4`, c.ID, after, owner, maxPendingSeqs)
	}
	if err != nil {
		return nil, fmt.Errorf("replyassist: pending messages: %w", err)
	}
	seqs, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return nil, fmt.Errorf("replyassist: pending messages: %w", err)
	}
	slices.Reverse(seqs)
	return seqs, nil
}

// usage is the owner's caps and what today spent of them.
type usage struct {
	DailyCap, OpusCap int
	Runs, OpusRuns    int
}

func (u usage) runsLeft() int32 { return int32(max(0, u.DailyCap-u.Runs)) }

func (u usage) opusLeft() int32 {
	return int32(max(0, min(u.OpusCap-u.OpusRuns, u.DailyCap-u.Runs)))
}

// loadUsage reads the owner's caps (the defaults without a profile row) and
// the runs begun on day.
func loadUsage(ctx context.Context, q querier, owner int64, day time.Time) (usage, error) {
	u := usage{DailyCap: DefaultDailyCap, OpusCap: DefaultOpusCap}
	err := q.QueryRow(ctx, `
		SELECT
			coalesce((SELECT reply_daily_cap FROM advisor_profiles WHERE user_id = $1), $3),
			coalesce((SELECT reply_opus_cap FROM advisor_profiles WHERE user_id = $1), $4),
			(SELECT count(*) FROM reply_analysis_runs WHERE owner_id = $1 AND day = $2),
			(SELECT count(*) FROM reply_analysis_runs WHERE owner_id = $1 AND day = $2 AND opus)`,
		owner, day, DefaultDailyCap, DefaultOpusCap).Scan(&u.DailyCap, &u.OpusCap, &u.Runs, &u.OpusRuns)
	if err != nil {
		return usage{}, fmt.Errorf("replyassist: load usage: %w", err)
	}
	return u, nil
}
