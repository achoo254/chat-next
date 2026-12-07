package intelbot_test

import (
	"bytes"
	"cmp"
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/botapi"
	"app.local/server/internal/bottest"
	"app.local/server/internal/brand"
	"app.local/server/internal/chat"
	"app.local/server/internal/intelbot"
	"app.local/server/internal/kb"
	"app.local/server/internal/store/testdb"
	"github.com/jackc/pgx/v5"
)

func TestMain(m *testing.M) {
	os.Exit(testdb.Main(m))
}

var sessionKey = []byte("test session key of 32 bytes ok!")

// clock is the bot's settable clock.
type clock struct {
	mu sync.Mutex
	at time.Time
}

func (c *clock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.at
}

func (c *clock) set(t time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.at = t
}

type world struct {
	t     *testing.T
	env   *bottest.Env
	kb    *kb.Service
	api   *botapi.Service
	bot   *intelbot.Service
	clock *clock
	// base is 10:00 (Asia/Saigon) yesterday: always in the past.
	base time.Time
}

func newWorld(t *testing.T) *world {
	t.Helper()
	ctx := context.Background()
	env := bottest.New(t)
	url := env.Store.Pool().Config().ConnString()
	if err := kb.Migrate(ctx, url, bottest.Quiet); err != nil {
		t.Fatal(err)
	}
	statePath := filepath.Join(t.TempDir(), "switch.json")
	connect := func(ctx context.Context) (*pgx.Conn, error) { return pgx.Connect(ctx, url) }
	for _, state := range []kb.State{kb.StateLegacy, kb.StateFrozen, kb.StateChatRead, kb.StateChat} {
		if err := kb.Change(ctx, connect, statePath, func(sw kb.Switch) (kb.Switch, error) { sw.State = state; return sw, nil }); err != nil {
			t.Fatal(err)
		}
	}
	kbSvc, err := kb.New(env.Store.Pool(), bottest.TenantID, statePath)
	if err != nil {
		t.Fatal(err)
	}
	api, err := botapi.New(botapi.Config{TenantID: bottest.TenantID, PublicOrigin: bottest.PublicOrigin, AppScheme: bottest.AppScheme,
		MiniAppKey: env.MiniApp.PublicKey()}, env.Chat, env.Admin, env.Updates, env.Limiter, bottest.Quiet)
	if err != nil {
		t.Fatal(err)
	}
	n := time.Now().In(chat.Saigon)
	base := time.Date(n.Year(), n.Month(), n.Day()-1, 10, 0, 0, 0, chat.Saigon)
	c := &clock{at: base}
	bot, err := intelbot.New(intelbot.Config{Chat: env.Chat, Admin: env.Admin, Updates: env.Updates, API: api, KB: kbSvc,
		Pool: env.Store.Pool(), Names: brand.Names{AppName: "Demo App", ShortName: "Demo"}, Origin: bottest.PublicOrigin,
		Logger: bottest.Quiet, Now: c.now})
	if err != nil {
		t.Fatal(err)
	}
	if err := bot.Ensure(ctx); err != nil {
		t.Fatal(err)
	}
	if err := kbSvc.EnableIntel(kb.IntelConfig{SessionKey: sessionKey, Notifier: bot}); err != nil {
		t.Fatal(err)
	}
	if err := kbSvc.EnableArch(kb.ArchConfig{SessionKey: sessionKey, Notifier: bot}); err != nil {
		t.Fatal(err)
	}
	runCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		bot.Run(runCtx)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	return &world{t: t, env: env, kb: kbSvc, api: api, bot: bot, clock: c, base: base}
}

// intel hands item key of owner over as the machine does; hot sets the band.
func (w *world) intel(owner int64, key, text string, hot bool, seen time.Time) int64 {
	w.t.Helper()
	trust, score := kb.IntelUnverified, 0.7
	if hot {
		trust, score = kb.IntelSourced, 0.95
	}
	in := kb.IntelInput{Key: key, Category: kb.IntelOwn, Trust: trust, Score: score, Text: text, CVEs: []string{"CVE-2026-0001"},
		LinkHosts: []string{"vendor.example"}, ChatCount: 2, FirstSeenAt: seen.Add(-time.Hour), LastSeenAt: seen}
	if _, err := w.kb.AddIntel(context.Background(), kb.Viewer{UserID: owner}, []kb.IntelInput{in}, ""); err != nil {
		w.t.Fatal(err)
	}
	items, err := w.kb.ListIntel(context.Background(), kb.Viewer{UserID: owner}, kb.IntelFilter{})
	if err != nil {
		w.t.Fatal(err)
	}
	for _, it := range items {
		if strings.Contains(it.Text, text) {
			return it.ID
		}
	}
	w.t.Fatalf("item %s not kept", key)
	return 0
}

// archReader gives owner a reader machine and an RSS source on trial.
func (w *world) archReader(owner int64, n byte) (machine, source int64) {
	w.t.Helper()
	ctx := context.Background()
	if err := w.env.Store.Pool().QueryRow(ctx, `
		INSERT INTO machines (tenant_id, user_id, name, os, arch, agent_version, public_key, secret_hash)
		VALUES ($1, $2, 'pc', 'linux', 'x64', '3.90.0', $3, $4) RETURNING id`,
		bottest.TenantID, owner, bytes.Repeat([]byte{n}, 32), bytes.Repeat([]byte{n + 100}, 32)).Scan(&machine); err != nil {
		w.t.Fatal(err)
	}
	v := kb.Viewer{UserID: owner}
	if _, err := w.kb.SetArchReader(ctx, v, machine, ""); err != nil {
		w.t.Fatal(err)
	}
	list, err := w.kb.AddArchSource(ctx, v, kb.ArchSourceInput{Kind: kb.ArchKindRSS, Ref: "https://feed.example.test/rss", Title: "Feed"}, "")
	if err != nil || len(list.Sources) != 1 {
		w.t.Fatalf("source %+v %v", list, err)
	}
	return machine, list.Sources[0].ID
}

func (w *world) arch(owner, machine, source int64, key, title string, score int, seen time.Time) {
	w.t.Helper()
	in := kb.ArchItemInput{Key: key, Kind: kb.ArchItemPattern, Title: title, Summary: "Tóm tắt " + title,
		PrimaryURL: "https://blog.example.test/" + key, SourceID: source, SocialScore: 10, Score: score, SeenAt: seen}
	if _, err := w.kb.AddArchItems(context.Background(), kb.Viewer{UserID: owner}, machine, []kb.ArchItemInput{in}, ""); err != nil {
		w.t.Fatal(err)
	}
}

// botChat is the bot's chat with user (created when missing).
func (w *world) botChat(user int64) int64 {
	w.t.Helper()
	id, err := w.env.Chat.BotNoticeChat(context.Background(), w.bot.BotID(), user)
	if err != nil || id == 0 {
		w.t.Fatalf("bot chat %d %v", id, err)
	}
	return id
}

// botMessages are the bot's messages in chatID as user sees them.
func (w *world) botMessages(user, chatID int64) []*appv1.Message {
	w.t.Helper()
	resp, err := w.env.Chat.GetHistory(context.Background(), user, &appv1.GetHistoryRequest{ChatId: chatID, Limit: 100})
	if err != nil {
		w.t.Fatal(err)
	}
	var out []*appv1.Message
	for _, m := range resp.GetMessages() {
		if m.GetFromId() == w.bot.BotID() {
			out = append(out, m)
		}
	}
	// In the order they were sent.
	slices.SortFunc(out, func(a, b *appv1.Message) int { return cmp.Compare(a.GetSeq(), b.GetSeq()) })
	return out
}

// waitBotMessages waits until the bot sent at least n messages in chatID.
func (w *world) waitBotMessages(user, chatID int64, n int) []*appv1.Message {
	w.t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if got := w.botMessages(user, chatID); len(got) >= n {
			return got
		}
		time.Sleep(20 * time.Millisecond)
	}
	w.t.Fatalf("the bot did not send %d messages in chat %d", n, chatID)
	return nil
}

func (w *world) say(user, chatID int64, text string) {
	w.t.Helper()
	if _, err := w.env.Chat.SendMessage(context.Background(), user, &appv1.SendMessageRequest{ChatId: chatID, Text: text}); err != nil {
		w.t.Fatal(err)
	}
}

// press presses the button with data on m and returns the bot's answer.
func (w *world) press(user int64, m *appv1.Message, data string) string {
	w.t.Helper()
	ctx := context.Background()
	p, err := w.env.Chat.PressInlineButton(ctx, user, &appv1.PressInlineButtonRequest{ChatId: m.GetChatId(), Seq: m.GetSeq(), CallbackData: []byte(data)})
	if err != nil {
		w.t.Fatal(err)
	}
	a, answered, err := w.env.Updates.AwaitAnswer(ctx, p.CallbackID, 10*time.Second)
	if err != nil || !answered {
		w.t.Fatalf("no answer to %s: %v", data, err)
	}
	return a.Text
}

// message reads message seq of chatID again.
func (w *world) message(user, chatID, seq int64) *appv1.Message {
	w.t.Helper()
	for _, m := range w.botMessages(user, chatID) {
		if m.GetSeq() == seq {
			return m
		}
	}
	w.t.Fatalf("message %d gone", seq)
	return nil
}

func buttonData(m *appv1.Message) []string {
	var out []string
	for _, row := range m.GetReplyMarkup().GetInlineKeyboard().GetRows() {
		for _, b := range row.GetButtons() {
			if d := b.GetCallbackData(); d != nil {
				out = append(out, string(d))
			} else {
				out = append(out, "url:"+b.GetUrl())
			}
		}
	}
	return out
}
