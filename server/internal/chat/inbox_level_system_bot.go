package chat

import (
	"context"
	"fmt"
	"time"
)

// isSystemBotChat reports whether c is a private chat with the assistant.
func (s *Service) isSystemBotChat(c *chatRow) bool {
	bot := s.SystemBot()
	return bot != 0 && c.Type == typePrivate && (c.UserLow == bot || c.UserHigh == bot)
}

// RaiseSystemBotInbox puts userID's chat with the assistant at the level now,
// after the server wrote a reminder there. It is the server's own path, not
// SetInboxLevel: no AI picks this level, and SetInboxLevel takes chats of
// Telegram and Zalo only. As for any chat, a muted chat or one hidden from
// AI keeps none, nor does a chat already read to its newest message and not
// marked as unread (Applied false), and reading the chat to its newest message
// or writing in it puts the level back to none. Raised reports that the
// level went up to now; Title names the chat for the push. NotFound for a
// chat the user was never in, PermissionDenied for one they left.
func (s *Service) RaiseSystemBotInbox(ctx context.Context, userID, chatID int64) (InboxLevelResult, error) {
	var out InboxLevelResult
	_, err := s.inTx(ctx, func(t *txn) error {
		out = InboxLevelResult{}
		c, m, err := s.activeChatFor(ctx, t.tx, chatID, userID, false)
		if err != nil {
			return err
		}
		if !s.isSystemBotChat(c) {
			return errInvalid("chat is not the chat with the assistant")
		}
		// The member's row, locked as SetInboxLevel and clearInboxLevel lock it.
		var old string
		var hidden, unreadMark bool
		var muteUntil int64
		if err := t.tx.QueryRow(ctx, `
			SELECT inbox_level, hidden_from_ai, mute_until, unread_mark FROM chat_members
			WHERE chat_id = $1 AND user_id = $2 FOR UPDATE`, c.ID, userID).Scan(&old, &hidden, &muteUntil, &unreadMark); err != nil {
			return fmt.Errorf("chat: load inbox level: %w", err)
		}
		out.Level = old
		if hidden || activeMute(muteUntil, time.Now()) != 0 {
			return nil
		}
		// After the lock, as in SetInboxLevel: the user may have read the
		// message already, with the chat open.
		waits, err := t.inboxUnread(ctx, c, m)
		if err != nil {
			return err
		}
		if !waits && !unreadMark {
			return nil
		}
		out.Applied = true
		if old == InboxNow {
			return nil
		}
		if err := t.writeInboxLevel(ctx, c.ID, userID, InboxNow); err != nil {
			return err
		}
		title, err := s.inboxTitle(ctx, t, c, userID)
		if err != nil {
			return err
		}
		out.Level, out.Raised, out.Title = InboxNow, true, title
		return nil
	})
	if err != nil {
		return InboxLevelResult{}, err
	}
	return out, nil
}
