package machineapi

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/chat"
	"app.local/server/internal/push"
	"connectrpc.com/connect"
)

// NotifyInbox records the "needs an answer" pushes.
func (n *notifier) NotifyInbox(_ context.Context, userID int64, notice push.InboxNotice) (int, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.inbox = append(n.inbox, notice)
	n.user = append(n.user, userID)
	return 1, nil
}

func (n *notifier) takeInbox() []push.InboxNotice {
	n.mu.Lock()
	defer n.mu.Unlock()
	out := n.inbox
	n.inbox = nil
	return out
}

// leveler stands in for chat.Service: chat 1 is the owner's Telegram chat,
// 2 is hidden from AI, 3 a chat of Chat itself, 4 muted; any other is not
// the owner's.
type leveler struct {
	mu    sync.Mutex
	calls []string
}

func (l *leveler) SetInboxLevel(_ context.Context, me, chatID int64, level string, _ float64) (chat.InboxLevelResult, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	switch chatID {
	case 1:
		l.calls = append(l.calls, level)
		return chat.InboxLevelResult{Applied: true, Level: level, Raised: level == chat.InboxNow, Title: "Nhóm thử"}, nil
	case 2:
		return chat.InboxLevelResult{}, chat.ErrInboxHidden
	case 3:
		return chat.InboxLevelResult{}, chat.ErrInboxNotBridged
	case 4:
		return chat.InboxLevelResult{}, chat.ErrInboxMuted
	default:
		return chat.InboxLevelResult{}, connect.NewError(connect.CodeNotFound, nil)
	}
}

func (l *leveler) levels() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]string(nil), l.calls...)
}

func (e *env) setInboxTriage(on bool) {
	e.t.Helper()
	if _, err := e.store.Pool().Exec(context.Background(), `
		INSERT INTO advisor_profiles (user_id, inbox_triage) VALUES ($1, $2)
		ON CONFLICT (user_id) DO UPDATE SET inbox_triage = excluded.inbox_triage`, e.userID, on); err != nil {
		e.t.Fatal(err)
	}
}

func (e *env) heartbeatInbox(secret string) bool {
	e.t.Helper()
	r, err := e.client.Heartbeat(context.Background(), withSecret(&appv1.HeartbeatRequest{AgentVersion: "3.39.0"}, secret))
	if err != nil {
		e.t.Fatal(err)
	}
	return r.Msg.GetInboxTriage()
}

// The heartbeat tells the sorting machine since when the switch is on, so it
// weighs a message that came before it heard of the switch; another machine,
// or any machine while the switch is off, hears no time.
func TestHeartbeatInboxTriageSince(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	e.svc.cfg.Inbox = &leveler{}
	_, secret := e.register()
	resp, err := e.client.RegisterMachine(ctx, withSecret(e.registerRequestFor(newKey(t)), e.token(ownerSub)))
	if err != nil {
		t.Fatal(err)
	}
	secondSecret := resp.Msg.GetMachineSecret()
	since := func(s string) int64 {
		t.Helper()
		r, err := e.client.Heartbeat(ctx, withSecret(&appv1.HeartbeatRequest{AgentVersion: "3.39.0"}, s))
		if err != nil {
			t.Fatal(err)
		}
		return r.Msg.GetInboxTriageSince()
	}
	if got := since(secret); got != 0 {
		t.Fatalf("switch off: since = %d", got)
	}
	on := time.Date(2026, 11, 29, 11, 15, 4, 700_000_000, time.UTC)
	if _, err := e.store.Pool().Exec(ctx, `
		INSERT INTO advisor_profiles (user_id, inbox_triage, inbox_triage_at) VALUES ($1, true, $2)
		ON CONFLICT (user_id) DO UPDATE SET inbox_triage = true, inbox_triage_at = excluded.inbox_triage_at`, e.userID, on); err != nil {
		t.Fatal(err)
	}
	if got := since(secret); got != on.Unix() {
		t.Fatalf("since = %d, want %d", got, on.Unix())
	}
	if got := since(secondSecret); got != 0 {
		t.Fatalf("the other machine hears since = %d", got)
	}
}

func TestSetChatInboxLevel(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	inbox := &leveler{}
	e.svc.cfg.Inbox = inbox
	first, secret := e.register()
	resp, err := e.client.RegisterMachine(ctx, withSecret(e.registerRequestFor(newKey(t)), e.token(ownerSub)))
	if err != nil {
		t.Fatal(err)
	}
	secondSecret := resp.Msg.GetMachineSecret()
	set := func(s string, chatID int64, level appv1.InboxLevel, p float64) (*connect.Response[appv1.SetChatInboxLevelResponse], error) {
		return e.client.SetChatInboxLevel(ctx, withSecret(&appv1.SetChatInboxLevelRequest{ChatId: chatID, Level: level, Probability: p}, s))
	}
	now := appv1.InboxLevel_INBOX_LEVEL_NOW

	if _, err := set("", 1, now, 0.9); connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("without a secret: %v", err)
	}
	// The switch is off by default: no machine levels anything.
	if e.heartbeatInbox(secret) || e.heartbeatInbox(secondSecret) {
		t.Fatal("a machine levels the inbox while the switch is off")
	}
	if _, err := set(secret, 1, now, 0.9); connect.CodeOf(err) != connect.CodeFailedPrecondition || !strings.Contains(err.Error(), "inbox_triage_off") {
		t.Fatalf("switch off: %v", err)
	}

	e.setInboxTriage(true)
	// Only the earliest machine levels (no machine was chosen for the digests).
	if !e.heartbeatInbox(secret) || e.heartbeatInbox(secondSecret) {
		t.Fatal("not the earliest machine alone")
	}
	if _, err := set(secondSecret, 1, now, 0.9); connect.CodeOf(err) != connect.CodePermissionDenied || !strings.Contains(err.Error(), "not_inbox_machine") {
		t.Fatalf("the other machine: %v", err)
	}

	for _, bad := range []*appv1.SetChatInboxLevelRequest{
		{ChatId: 1, Level: appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED, Probability: 0.9},
		{ChatId: 1, Level: now, Probability: 1.2},
		{ChatId: 0, Level: now, Probability: 0.9},
	} {
		if _, err := e.client.SetChatInboxLevel(ctx, withSecret(bad, secret)); connect.CodeOf(err) != connect.CodeInvalidArgument {
			t.Fatalf("%v: %v", bad, err)
		}
	}
	for chatID, reason := range map[int64]string{2: "chat_hidden_from_ai", 3: "chat_not_bridged", 4: "chat_muted"} {
		if _, err := set(secret, chatID, now, 0.9); connect.CodeOf(err) != connect.CodePermissionDenied || !strings.Contains(err.Error(), reason) {
			t.Fatalf("chat %d: %v", chatID, err)
		}
	}
	if _, err := set(secret, 99, now, 0.9); connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("not the owner's chat: %v", err)
	}
	if got := e.notifier.takeInbox(); len(got) != 0 {
		t.Fatalf("refused levels pushed %v", got)
	}

	r, err := set(secret, 1, now, 0.9)
	if err != nil || !r.Msg.GetApplied() || r.Msg.GetLevel() != now {
		t.Fatalf("now: %v %v", r, err)
	}
	if _, err := set(secret, 1, appv1.InboxLevel_INBOX_LEVEL_LATER, 0.9); err != nil {
		t.Fatal(err)
	}
	if got := inbox.levels(); len(got) != 2 || got[0] != chat.InboxNow || got[1] != chat.InboxLater {
		t.Fatalf("levels kept = %v", got)
	}
	// One push for the chat that went up to now: its name, no message.
	pushed := e.notifier.takeInbox()
	if len(pushed) != 1 || pushed[0].ChatID != 1 || pushed[0].Title != "Nhóm thử" {
		t.Fatalf("pushes = %+v", pushed)
	}
	// The pushes of one machine are bounded.
	for range 10 {
		if _, err := set(secret, 1, now, 0.9); err != nil {
			t.Fatal(err)
		}
	}
	if got := len(e.notifier.takeInbox()); got > 3 {
		t.Fatalf("%d pushes in a row", got)
	}

	// Turned off again: refused, and the heartbeat says so.
	e.setInboxTriage(false)
	if e.heartbeatInbox(secret) {
		t.Fatal("still levelling after the switch went off")
	}
	// A removed machine is refused, and the next one takes over.
	e.setInboxTriage(true)
	if err := e.store.RevokeMachine(ctx, tenant, e.userID, first); err != nil {
		t.Fatal(err)
	}
	if _, err := set(secret, 1, now, 0.9); connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("removed machine: %v", err)
	}
	if !e.heartbeatInbox(secondSecret) {
		t.Fatal("the remaining machine does not take over")
	}

	bare := &Service{cfg: e.svc.cfg, store: e.store, limiter: e.svc.limiter, logger: quiet}
	bare.cfg.Inbox = nil
	if _, err := bare.SetChatInboxLevel(ctx, withSecret(&appv1.SetChatInboxLevelRequest{ChatId: 1, Level: now, Probability: 0.9}, secondSecret)); connect.CodeOf(err) != connect.CodeUnimplemented {
		t.Fatalf("without the inbox: %v", err)
	}
}
