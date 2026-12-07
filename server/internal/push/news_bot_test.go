package push

import (
	"context"
	"strings"
	"testing"

	appv1 "app.local/server/gen/app/v1"
)

// The pushes of the «Tình báo» bot's messages never carry their text, with
// or without the preview setting; other senders' pushes are unchanged.
func TestNewsBotPushHidesTheText(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	news, reader, friend := e.User("news_sender"), e.User("reader_user"), e.User("friend_user")
	e.svc.SetNewsBot(news)
	phone := e.device(reader, LocaleVI)
	newsChat := e.private(news, reader)
	friendChat := e.private(friend, reader)
	e.catchUp()
	e.planned()

	const secret = "Lỗ hổng nghiêm trọng ở máy chủ nội bộ"
	e.send(news, newsChat, secret)
	e.send(friend, friendChat, "hello there")
	e.catchUp()
	jobs := jobsFor(e.planned(), phone)
	if len(jobs) != 2 {
		t.Fatalf("%d pushes", len(jobs))
	}
	var bodies []string
	for _, j := range jobs {
		p := payloadOf(t, j, phone)
		if strings.Contains(p.Title+p.Body, "Lỗ hổng") {
			t.Fatalf("the news text leaked: %+v", p)
		}
		bodies = append(bodies, p.Body)
	}
	if bodies[0] != "Có tin tình báo mới" || bodies[1] != "hello there" {
		t.Fatalf("bodies %q", bodies)
	}

	// Without previews the news push still shows only the general line.
	off := false
	if _, err := e.Chat.SetNotificationSettings(ctx, reader, &appv1.SetNotificationSettingsRequest{PrivatePreview: &off}); err != nil {
		t.Fatal(err)
	}
	e.send(news, newsChat, secret)
	e.catchUp()
	jobs = jobsFor(e.planned(), phone)
	if len(jobs) != 1 {
		t.Fatalf("%d pushes", len(jobs))
	}
	if p := payloadOf(t, jobs[0], phone); p.Title != appName || p.Body != "Có tin tình báo mới" {
		t.Fatalf("payload %+v", p)
	}
	for _, locale := range []string{LocaleVI, LocaleEN, LocaleZhCN} {
		if copies[locale].newsBot == "" {
			t.Fatalf("%s: no news bot line", locale)
		}
	}
}
