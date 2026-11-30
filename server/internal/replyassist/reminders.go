package replyassist

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"strings"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/botapi"
	"app.local/server/internal/chat"
	"app.local/server/internal/push"
	"connectrpc.com/connect"
)

// The reminders: by the clock alone, never an AI, the server writes to the
// owner in their chat with the assistant when an open item is past its due
// time (once per item, the items of one pass in one message) and when the
// day's runs reach 80% and 100% of a cap (once per level per day). Each
// message puts that chat at the inbox level now and pushes "needs an
// answer"; reading the chat puts the level back to none.
const (
	// RemindEvery is how often overdue items are looked for.
	RemindEvery = 10 * time.Minute
	// CapCheckEvery is how often the day's runs are weighed against the caps.
	CapCheckEvery = time.Minute
	// deliverTimeout bounds one message with its level and push.
	deliverTimeout = 30 * time.Second
)

// NoticeChats is what the reminders need of the chats (chat.Service).
type NoticeChats interface {
	SystemBot() int64
	SystemBotNoticeChat(ctx context.Context, userID int64) (int64, error)
	RaiseSystemBotInbox(ctx context.Context, userID, chatID int64) (chat.InboxLevelResult, error)
	UserLocale(ctx context.Context, userID int64) (string, error)
}

// BotSender sends as the assistant (botapi.Service).
type BotSender interface {
	SendAsSystemBot(ctx context.Context, botID int64, m botapi.OutgoingMessage) (*appv1.Message, error)
}

// InboxPusher sends the "needs an answer" push (push.Service).
type InboxPusher interface {
	NotifyInbox(ctx context.Context, userID int64, n push.InboxNotice) (int, error)
}

// ReminderDeps wires the reminders.
type ReminderDeps struct {
	Chats NoticeChats
	Bot   BotSender
	// Push may be nil: no push, the message and the level still go.
	Push InboxPusher
	// Origin is the public origin of the web app, for the links to chats.
	Origin string
}

// Reminders writes the owner's reminders and cap warnings.
type Reminders struct {
	s    *Service
	deps ReminderDeps
}

// NewReminders returns the reminders of s.
func NewReminders(s *Service, deps ReminderDeps) (*Reminders, error) {
	if s == nil || deps.Chats == nil || deps.Bot == nil || deps.Origin == "" {
		return nil, errors.New("replyassist: missing reminder dependency")
	}
	deps.Origin = strings.TrimRight(deps.Origin, "/")
	return &Reminders{s: s, deps: deps}, nil
}

// Run looks for due reminders and warnings once at start, then on their
// tickers, until ctx ends.
func (r *Reminders) Run(ctx context.Context) {
	remind, caps := time.NewTicker(RemindEvery), time.NewTicker(CapCheckEvery)
	defer remind.Stop()
	defer caps.Stop()
	r.pass(ctx, "overdue reminders", r.RemindOverdue)
	r.pass(ctx, "cap warnings", r.WarnCaps)
	for {
		select {
		case <-ctx.Done():
			return
		case <-remind.C:
			r.pass(ctx, "overdue reminders", r.RemindOverdue)
		case <-caps.C:
			r.pass(ctx, "cap warnings", r.WarnCaps)
		}
	}
}

func (r *Reminders) pass(ctx context.Context, what string, fn func(context.Context) error) {
	if err := fn(ctx); err != nil && ctx.Err() == nil {
		r.s.logger.Warn("replyassist: "+what+" failed", "err", err)
	}
}

// errNoAssistant: the tenant runs without its assistant; nothing is marked
// sent, so the reminders go out once it is back.
var errNoAssistant = errors.New("replyassist: no assistant")

// deliver writes text in owner's chat with the assistant, raises that chat
// to now and pushes "needs an answer". delivered is false when the owner
// cannot be written to (they deleted the chat or blocked the assistant):
// the caller records the reminder as done all the same. An error leaves it
// to the next pass; randomID makes that pass's send return the first
// message instead of a second one.
func (r *Reminders) deliver(ctx context.Context, owner int64, text string, randomID int64) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, deliverTimeout)
	defer cancel()
	bot := r.deps.Chats.SystemBot()
	if bot == 0 {
		return false, errNoAssistant
	}
	chatID, err := r.deps.Chats.SystemBotNoticeChat(ctx, owner)
	if err != nil {
		return false, err
	}
	if chatID == 0 {
		r.s.logger.Info("reminder not delivered: no chat with the assistant", "user_id", owner)
		return false, nil
	}
	_, err = r.deps.Bot.SendAsSystemBot(ctx, bot, botapi.OutgoingMessage{ChatID: chatID, Text: text, RandomID: randomID})
	if connect.CodeOf(err) == connect.CodePermissionDenied {
		r.s.logger.Info("reminder not delivered: the user blocked the assistant", "user_id", owner)
		return false, nil
	}
	if err != nil {
		return false, err
	}
	// The message is out: a failure below is only logged.
	res, err := r.deps.Chats.RaiseSystemBotInbox(ctx, owner, chatID)
	if err != nil {
		r.s.logger.Warn("reminder inbox level not set", "err", err)
		return true, nil
	}
	if res.Raised && r.deps.Push != nil {
		if _, err := r.deps.Push.NotifyInbox(ctx, owner, push.InboxNotice{ChatID: chatID, Title: res.Title, At: r.s.now()}); err != nil {
			r.s.logger.Warn("reminder push failed", "err", err)
		}
	}
	return true, nil
}

// copyFor is the reminder text of owner's language.
func (r *Reminders) copyFor(ctx context.Context, owner int64) (reminderCopy, error) {
	lang, err := r.deps.Chats.UserLocale(ctx, owner)
	if err != nil {
		return reminderCopy{}, err
	}
	return reminderCopyOf(lang), nil
}

// noticeRandomID derives a message's random_id (below 2^53, not 0) from
// what caused it, so sending it again returns the first message.
func noticeRandomID(cause string, ids ...int64) int64 {
	b := []byte("replyassist:" + cause)
	for _, id := range ids {
		b = binary.BigEndian.AppendUint64(b, uint64(id))
	}
	sum := sha256.Sum256(b)
	return int64(binary.BigEndian.Uint64(sum[:8])&(1<<53-1)) | 1
}
