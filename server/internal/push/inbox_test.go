package push

import (
	"context"
	"strings"
	"testing"
	"time"

	"app.local/server/internal/webpush"
)

func TestNotifyInbox(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	an, binh := e.User("an_user"), e.User("binh_user")
	phone := e.device(an, LocaleVI)
	laptop := e.device(an, LocaleEN)
	desk := e.device(an, LocaleZhCN)
	other := e.device(binh, LocaleVI)
	n, err := e.svc.NotifyInbox(ctx, an, InboxNotice{ChatID: 42, Title: "Nhóm thử", At: time.UnixMilli(1000)})
	if err != nil || n != 3 {
		t.Fatalf("queued %d: %v", n, err)
	}
	jobs := e.planned()
	if len(jobsFor(jobs, other)) != 0 {
		t.Fatal("pushed to another user")
	}
	for _, c := range []struct {
		target device
		body   string
	}{
		{phone, "Cần trả lời: Nhóm thử"},
		{laptop, "Needs an answer: Nhóm thử"},
		{desk, "需要回复：Nhóm thử"},
	} {
		got := jobsFor(jobs, c.target)
		if len(got) != 1 {
			t.Fatalf("%d pushes", len(got))
		}
		p := payloadOf(t, got[0], c.target)
		// The chat's notification (the service worker reads it as one), with no message text.
		want := Payload{Kind: KindInbox, ChatID: 42, Title: appName, Body: c.body, Tag: "chat:42", URL: "/c/42", Timestamp: 1000}
		if p != want {
			t.Fatalf("payload %+v", p)
		}
		if msg := got[0].notification; msg.Urgency != webpush.UrgencyHigh || msg.Topic != "inbox42" || msg.TTL != inboxTTL {
			t.Fatalf("message options %+v", msg)
		}
	}

	// A chat without a name, and a long name cut.
	if got := e.svc.inboxNotification(InboxNotice{ChatID: 1}, LocaleVI); !strings.Contains(string(got.Payload), "Có một chat cần bạn trả lời") {
		t.Fatalf("unnamed: %s", got.Payload)
	}
	long := strings.Repeat("ă", 100)
	if got := e.svc.inboxNotification(InboxNotice{ChatID: 1, Title: long}, LocaleVI); strings.Contains(string(got.Payload), long) || !strings.Contains(string(got.Payload), "…") {
		t.Fatalf("long name: %s", got.Payload)
	}
}
