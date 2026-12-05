package chatmcp

import (
	"context"
	"sync"
	"testing"
	"time"

	"app.local/server/internal/bridge"
	"app.local/server/internal/kb"
	"app.local/server/internal/ratelimit"
)

// fakeArchTelegram answers the Telegram look-ups and counts them.
type fakeArchTelegram struct {
	mu    sync.Mutex
	calls int
	err   error
}

func (f *fakeArchTelegram) count() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	return f.err
}

func (f *fakeArchTelegram) n() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls
}

func (f *fakeArchTelegram) setErr(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.err = err
}

func (f *fakeArchTelegram) SearchPublicChannels(_ context.Context, _ int64, query string) ([]bridge.PublicChannel, error) {
	if err := f.count(); err != nil {
		return nil, err
	}
	return []bridge.PublicChannel{{Username: "fake_arch_one", Title: "Kênh " + query, Participants: 1200}}, nil
}

func (f *fakeArchTelegram) SimilarChannels(_ context.Context, _ int64, username string) ([]bridge.PublicChannel, error) {
	if err := f.count(); err != nil {
		return nil, err
	}
	return []bridge.PublicChannel{{Username: username + "_two", Title: "Hai"}}, nil
}

func (f *fakeArchTelegram) SampleChannel(_ context.Context, _ int64, _ string, limit int) ([]bridge.ChannelPost, error) {
	if err := f.count(); err != nil {
		return nil, err
	}
	posts := []bridge.ChannelPost{{Date: time.Date(2026, 12, 1, 3, 0, 0, 0, time.UTC), Text: "Bài mới"}}
	if limit != archSampleDefault {
		posts = append(posts, bridge.ChannelPost{Date: time.Date(2026, 11, 30, 3, 0, 0, 0, time.UTC), Text: "Bài cũ"})
	}
	return posts, nil
}

// Only the chosen reader looks Telegram up, within the owner's hourly budget.
func TestKBArchTelegramTools(t *testing.T) {
	e := newKBEnv(t, toChat...)
	ctx := context.Background()
	if err := e.kb.EnableArch(kb.ArchConfig{SessionKey: []byte("test session key of 32 bytes ok!")}); err != nil {
		t.Fatal(err)
	}
	tg := &fakeArchTelegram{}
	e.h.cfg.ArchTelegram = tg
	e.h.cfg.Limiter = ratelimit.NewMemory()
	pc, mac := e.intelMachine(e.owner, 1), e.intelMachine(e.owner, 2)
	if _, err := e.kb.SetArchReader(ctx, kb.Viewer{UserID: e.owner}, pc, ""); err != nil {
		t.Fatal(err)
	}
	reader := e.client(e.owner, ScopeKBRead)

	out, text := mustCall(t, reader, "kb_arch_telegram_search", map[string]any{"machine_id": pc, "query": "kiến trúc"})
	channels, _ := out["channels"].([]any)
	if len(channels) != 1 {
		t.Fatalf("search %s", text)
	}
	if c := channels[0].(map[string]any); c["username"] != "fake_arch_one" || c["title"] != "Kênh kiến trúc" || c["participants"] != float64(1200) {
		t.Fatalf("channel %v", c)
	}
	out, text = mustCall(t, reader, "kb_arch_telegram_similar", map[string]any{"machine_id": pc, "username": "fake_arch_one"})
	if channels, _ = out["channels"].([]any); len(channels) != 1 || channels[0].(map[string]any)["username"] != "fake_arch_one_two" {
		t.Fatalf("similar %s", text)
	}
	out, text = mustCall(t, reader, "kb_arch_telegram_sample", map[string]any{"machine_id": pc, "username": "fake_arch_one", "limit": 5})
	posts, _ := out["posts"].([]any)
	if len(posts) != 2 || posts[0].(map[string]any)["date"] != "2026-12-01T03:00:00Z" || posts[0].(map[string]any)["text"] != "Bài mới" {
		t.Fatalf("sample %s", text)
	}

	// Any other machine, or another account, is refused before Telegram is asked.
	before := tg.n()
	wantToolError(t, reader, "kb_arch_telegram_search", map[string]any{"machine_id": mac, "query": "x"}, "kb_arch_not_reader")
	wantToolError(t, reader, "kb_arch_telegram_similar", map[string]any{"machine_id": mac, "username": "fake_arch_one"}, "kb_arch_not_reader")
	wantToolError(t, reader, "kb_arch_telegram_sample", map[string]any{"machine_id": mac, "username": "fake_arch_one"}, "kb_arch_not_reader")
	other := e.client(e.other, ScopeKBRead)
	wantToolError(t, other, "kb_arch_telegram_search", map[string]any{"machine_id": pc, "query": "x"}, "kb_arch_not_reader")
	if tg.n() != before {
		t.Fatalf("Telegram asked for a machine that is not the reader: %d calls", tg.n()-before)
	}

	// The bridge's refusals reach the machine as codes.
	tg.setErr(&bridge.RateLimitError{RetryAfter: 30 * time.Second})
	wantToolError(t, reader, "kb_arch_telegram_search", map[string]any{"machine_id": pc, "query": "x"}, "flood_wait")
	tg.setErr(bridge.ErrNoSuchChannel)
	wantToolError(t, reader, "kb_arch_telegram_sample", map[string]any{"machine_id": pc, "username": "fake_arch_one"}, "not_found")
	tg.setErr(nil)

	// 30 calls an hour for the three tools together.
	for tg.n() < 30 {
		mustCall(t, reader, "kb_arch_telegram_search", map[string]any{"machine_id": pc, "query": "x"})
	}
	wantToolError(t, reader, "kb_arch_telegram_sample", map[string]any{"machine_id": pc, "username": "fake_arch_one"}, "rate_limited")
	if n := tg.n(); n != 30 {
		t.Fatalf("%d calls past the budget", n)
	}
}

func TestKBArchTelegramToolsWithoutTheBridge(t *testing.T) {
	e := newKBEnv(t, toChat...)
	ctx := context.Background()
	if err := e.kb.EnableArch(kb.ArchConfig{SessionKey: []byte("test session key of 32 bytes ok!")}); err != nil {
		t.Fatal(err)
	}
	pc := e.intelMachine(e.owner, 1)
	if _, err := e.kb.SetArchReader(ctx, kb.Viewer{UserID: e.owner}, pc, ""); err != nil {
		t.Fatal(err)
	}
	wantToolError(t, e.client(e.owner, ScopeKBRead), "kb_arch_telegram_search", map[string]any{"machine_id": pc, "query": "x"}, "no_telegram")
}
