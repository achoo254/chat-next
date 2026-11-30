package chat

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"github.com/jackc/pgx/v5"
)

// The chat inbox (owner, 29/11/2026): the user's machine has Jev level the
// newest messages of the user's Telegram and Zalo chats with the account's
// TypeSafe key, which never reaches the server, and sends the level here
// (MachineAgentService.SetChatInboxLevel). The server keeps only the level
// (chat_members.inbox_level), never text. Reading the chat to its newest
// message (in a forum: every topic to its newest message of someone else) or
// writing in it puts the level back to none. A chat hidden from
// AI, a muted chat and a chat of any other app are never levelled.

// Levels of chat_members.inbox_level.
const (
	InboxNone  = "none"
	InboxNow   = "now"
	InboxLater = "later"
	InboxInfo  = "info"
)

// inboxSureMin: a pick Jev is less sure of than this is "later".
const inboxSureMin = 0.6

// inboxApps are the apps whose chats are levelled.
var inboxApps = map[string]bool{"telegram": true, "zalo": true}

var (
	// ErrInboxHidden: the user hid the chat from AI.
	ErrInboxHidden = errors.New("chat: chat hidden from AI")
	// ErrInboxNotBridged: the chat is not synced with Telegram or Zalo.
	ErrInboxNotBridged = errors.New("chat: chat not synced with Telegram or Zalo")
	// ErrInboxMuted: the user muted the chat.
	ErrInboxMuted = errors.New("chat: chat muted")
)

var inboxWire = map[string]appv1.InboxLevel{
	InboxNone:  appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED,
	InboxNow:   appv1.InboxLevel_INBOX_LEVEL_NOW,
	InboxLater: appv1.InboxLevel_INBOX_LEVEL_LATER,
	InboxInfo:  appv1.InboxLevel_INBOX_LEVEL_INFO,
}

// InboxLevelWire is Dialog.inbox_level of a stored level (unknown reads as none).
func InboxLevelWire(level string) appv1.InboxLevel {
	return inboxWire[level]
}

// InboxLevelResult is what SetInboxLevel did.
type InboxLevelResult struct {
	// Applied is false when the user had read the chat to its newest
	// message already: it keeps no level.
	Applied bool
	// Level is the chat's level now.
	Level string
	// Raised: the chat went up to now; Title names it for the push.
	Raised bool
	Title  string
}

// SetInboxLevel stores the level the user's machine picked for a chat of
// the user, with Jev's probability sure (0 to 1): an unsure pick is later.
// The user's sessions get dialog_inbox_level when it changes. NotFound for a
// chat the user was never in, PermissionDenied for one they left;
// ErrInboxHidden, ErrInboxNotBridged and ErrInboxMuted for a chat that is
// never levelled.
func (s *Service) SetInboxLevel(ctx context.Context, me, chatID int64, level string, sure float64) (InboxLevelResult, error) {
	switch level {
	case InboxNow, InboxLater, InboxInfo:
	default:
		return InboxLevelResult{}, errInvalid("level must be now, later or info")
	}
	// NaN fails both comparisons and is refused too.
	if !(sure >= 0 && sure <= 1) {
		return InboxLevelResult{}, errInvalid("probability must be 0 to 1")
	}
	if sure < inboxSureMin {
		level = InboxLater
	}
	var out InboxLevelResult
	_, err := s.inTx(ctx, func(t *txn) error {
		out = InboxLevelResult{}
		c, m, err := s.activeChatFor(ctx, t.tx, chatID, me, false)
		if err != nil {
			return err
		}
		if !inboxApps[c.ExternalApp] {
			return ErrInboxNotBridged
		}
		// The member's row, locked first: a read, a message or a setting of
		// the member that clears the level (clearInboxLevel locks the same
		// row) commits before or after this one, never in between. The
		// settings are read again under the lock.
		var old string
		var hidden, unreadMark bool
		var muteUntil int64
		if err := t.tx.QueryRow(ctx, `
			SELECT inbox_level, hidden_from_ai, mute_until, unread_mark FROM chat_members
			WHERE chat_id = $1 AND user_id = $2 FOR UPDATE`, c.ID, me).Scan(&old, &hidden, &muteUntil, &unreadMark); err != nil {
			return fmt.Errorf("chat: load inbox level: %w", err)
		}
		switch {
		case hidden:
			return ErrInboxHidden
		case activeMute(muteUntil, time.Now()) != 0:
			return ErrInboxMuted
		}
		// Statements of their own, after the lock: they see a read committed
		// while this one waited for the row.
		waits, err := t.inboxUnread(ctx, c, m)
		if err != nil {
			return err
		}
		out.Level = old
		if !waits && !unreadMark {
			// Read while Jev weighed it: nothing waits for the user.
			return nil
		}
		out.Applied = true
		if old == level {
			return nil
		}
		if err := t.writeInboxLevel(ctx, c.ID, me, level); err != nil {
			return err
		}
		out.Level = level
		if level == InboxNow {
			out.Raised = true
			title, err := s.inboxTitle(ctx, t, c, me)
			if err != nil {
				return err
			}
			out.Title = title
		}
		return nil
	})
	if err != nil {
		return InboxLevelResult{}, err
	}
	return out, nil
}

// inboxTitle is the chat's name as the user sees it: its title, or the
// other person of a private chat.
func (s *Service) inboxTitle(ctx context.Context, t *txn, c *chatRow, me int64) (string, error) {
	if c.Title != "" || c.Type != typePrivate {
		return c.Title, nil
	}
	var name string
	err := t.tx.QueryRow(ctx, `SELECT name FROM users WHERE id = $1`, c.peerOf(me)).Scan(&name)
	if err != nil && !isNoRows(err) {
		return "", fmt.Errorf("chat: inbox chat name: %w", err)
	}
	return name, nil
}

// writeInboxLevel stores my level of a chat and tells my sessions.
func (t *txn) writeInboxLevel(ctx context.Context, chatID, me int64, level string) error {
	if _, err := t.tx.Exec(ctx, `UPDATE chat_members SET inbox_level = $3, inbox_level_at = now() WHERE chat_id = $1 AND user_id = $2`,
		chatID, me, level); err != nil {
		return fmt.Errorf("chat: set inbox level: %w", err)
	}
	t.tellInboxLevel(chatID, me, level)
	return nil
}

func (t *txn) tellInboxLevel(chatID, me int64, level string) {
	ev := t.event(kindDialogInboxLevel, chatID, me)
	t.toUsers(ev, []int64{me}, &appv1.Update{Kind: &appv1.Update_DialogInboxLevel{DialogInboxLevel: &appv1.UpdateDialogInboxLevel{
		ChatId: chatID, Level: InboxLevelWire(level),
	}}})
}

// levelled reports whether a chat can hold an inbox level: a chat of an app
// the machine levels, or the chat with the assistant, which the server's
// reminders raise (RaiseSystemBotInbox). The clears below skip every other
// chat without a query.
func (t *txn) levelled(c *chatRow) bool {
	return inboxApps[c.ExternalApp] || t.s.isSystemBotChat(c)
}

// clearInboxLevel puts my level of a chat back to none (I read it to its
// newest message, wrote in it, muted it or hid it from AI); my sessions hear
// of it only when it had one. It locks my member row, as SetInboxLevel does,
// so a level being set meanwhile is cleared after it commits, or sees what
// this transaction wrote.
func (t *txn) clearInboxLevel(ctx context.Context, chatID, me int64) error {
	level, err := t.lockInboxLevel(ctx, chatID, me)
	if err != nil || level == InboxNone {
		return err
	}
	if _, err := t.tx.Exec(ctx, `UPDATE chat_members SET inbox_level = 'none', inbox_level_at = now() WHERE chat_id = $1 AND user_id = $2`,
		chatID, me); err != nil {
		return fmt.Errorf("chat: clear inbox level: %w", err)
	}
	t.tellInboxLevel(chatID, me, InboxNone)
	return nil
}

// lockInboxLevel locks my member row of a chat, as SetInboxLevel and
// clearInboxLevel do, and returns my level of it (none when I am not in it).
func (t *txn) lockInboxLevel(ctx context.Context, chatID, me int64) (string, error) {
	var level string
	err := t.tx.QueryRow(ctx, `SELECT inbox_level FROM chat_members WHERE chat_id = $1 AND user_id = $2 FOR UPDATE`, chatID, me).Scan(&level)
	if isNoRows(err) {
		return InboxNone, nil
	}
	if err != nil {
		return "", fmt.Errorf("chat: lock inbox level: %w", err)
	}
	return level, nil
}

// inboxUnread reports whether the chat still holds something I have not
// read. A forum is read per topic: something is unread when a topic has a
// message of someone else above my read position of that topic (the
// chat-wide position counts for nothing there, as in the unread count);
// any other chat is unread while my position is below its newest message.
func (t *txn) inboxUnread(ctx context.Context, c *chatRow, m *memberRow) (bool, error) {
	if c.Forum {
		rs, err := t.s.readState(ctx, t.tx, c, m)
		if err != nil {
			return false, fmt.Errorf("chat: inbox read state: %w", err)
		}
		return rs.unread > 0, nil
	}
	var read, last int64
	if err := t.tx.QueryRow(ctx, `
		SELECT coalesce((SELECT read_inbox_max_seq FROM chat_read_states WHERE chat_id = $1 AND user_id = $2 AND topic_id = 0), 0),
			(SELECT last_seq FROM chats WHERE id = $1)`, c.ID, m.UserID).Scan(&read, &last); err != nil {
		return false, fmt.Errorf("chat: load inbox read position: %w", err)
	}
	return read < last, nil
}

// clearForumInboxLevelIfRead puts my level of a forum back to none once
// every topic is read and the chat is not marked as unread; level is what
// lockInboxLevel returned before my positions moved.
func (t *txn) clearForumInboxLevelIfRead(ctx context.Context, c *chatRow, m *memberRow, level string) error {
	if level == InboxNone {
		return nil
	}
	unread, err := t.inboxUnread(ctx, c, m)
	if err != nil || unread {
		return err
	}
	var marked bool
	if err := t.tx.QueryRow(ctx, `SELECT unread_mark FROM chat_members WHERE chat_id = $1 AND user_id = $2`, c.ID, m.UserID).Scan(&marked); err != nil {
		return fmt.Errorf("chat: load unread mark: %w", err)
	}
	if marked {
		return nil
	}
	return t.clearInboxLevel(ctx, c.ID, m.UserID)
}

// clearInboxLevels puts every level of my chats back to none (I turned "Xếp
// hộp thư bằng AI" off); my sessions hear of each.
func (t *txn) clearInboxLevels(ctx context.Context, me int64) error {
	rows, err := t.tx.Query(ctx, `
		UPDATE chat_members SET inbox_level = 'none', inbox_level_at = now()
		WHERE user_id = $1 AND inbox_level <> 'none' RETURNING chat_id`, me)
	if err != nil {
		return fmt.Errorf("chat: clear inbox levels: %w", err)
	}
	chats, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return fmt.Errorf("chat: clear inbox levels: %w", err)
	}
	slices.Sort(chats)
	for _, chatID := range chats {
		t.tellInboxLevel(chatID, me, InboxNone)
	}
	return nil
}
