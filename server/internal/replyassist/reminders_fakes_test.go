package replyassist

import (
	"context"
	"errors"
	"sync"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/botapi"
	"app.local/server/internal/chat"
	"app.local/server/internal/push"
	"connectrpc.com/connect"
)

// noticeChat is the owner's chat with the assistant in the fakes.
const noticeChat int64 = 9001

// notices fakes the assistant's chat, sender and push, recording what went
// out.
type notices struct {
	mu      sync.Mutex
	bot     int64
	sendErr error
	sent    []botapi.OutgoingMessage
	raised  int
	pushes  []push.InboxNotice
	// level is the fake chat's inbox level: a raise only reports Raised when
	// it was none, as the chat service does.
	level string
}

func (n *notices) SystemBot() int64 {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.bot
}

func (n *notices) SystemBotNoticeChat(context.Context, int64) (int64, error) { return noticeChat, nil }

func (n *notices) RaiseSystemBotInbox(_ context.Context, _, chatID int64) (chat.InboxLevelResult, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if chatID != noticeChat {
		return chat.InboxLevelResult{}, errors.New("not the notice chat")
	}
	n.raised++
	if n.level == chat.InboxNow {
		return chat.InboxLevelResult{Applied: true, Level: chat.InboxNow}, nil
	}
	n.level = chat.InboxNow
	return chat.InboxLevelResult{Applied: true, Level: chat.InboxNow, Raised: true, Title: "Trợ lý"}, nil
}

func (n *notices) UserLocale(context.Context, int64) (string, error) { return "vi", nil }

func (n *notices) SendAsSystemBot(_ context.Context, botID int64, m botapi.OutgoingMessage) (*appv1.Message, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if botID != n.bot {
		return nil, errors.New("wrong bot")
	}
	if n.sendErr != nil {
		return nil, n.sendErr
	}
	n.sent = append(n.sent, m)
	return &appv1.Message{}, nil
}

func (n *notices) NotifyInbox(_ context.Context, _ int64, notice push.InboxNotice) (int, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.pushes = append(n.pushes, notice)
	return 1, nil
}

// read is the owner reading the chat: its level goes back to none.
func (n *notices) read() {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.level = ""
}

// take returns the texts sent since the last call.
func (n *notices) take() []string {
	n.mu.Lock()
	defer n.mu.Unlock()
	out := make([]string, len(n.sent))
	for i, m := range n.sent {
		out[i] = m.Text
	}
	n.sent = nil
	return out
}

var errBlocked = connect.NewError(connect.CodePermissionDenied, errors.New("no_consent"))

// newReminders returns the fixture's reminders over fake notices.
func (f *fixture) newReminders(t *testing.T) (*Reminders, *notices) {
	t.Helper()
	n := &notices{bot: 77}
	r, err := NewReminders(f.svc, ReminderDeps{Chats: n, Bot: n, Push: n, Origin: "https://chat.example/"})
	if err != nil {
		t.Fatal(err)
	}
	return r, n
}
