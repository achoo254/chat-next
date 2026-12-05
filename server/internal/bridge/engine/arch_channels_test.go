package engine_test

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"

	"app.local/server/internal/bridge"
	"app.local/server/internal/bridge/contracttest"
	"app.local/server/internal/bridge/engine"
	"app.local/server/internal/bridge/feature"
)

// channelsApp is the fake with public channels: it joins the made-up channel
// it is asked for and reads a fixed sample.
type channelsApp struct {
	*contracttest.Fake
	mu        sync.Mutex
	member    bool // the account is in the channel already
	joins     []string
	searched  []string
	joinError error
}

func (a *channelsApp) JoinArchived(_ context.Context, _ bridge.Account, username string) (bridge.ArchivedJoin, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.joins = append(a.joins, username)
	if a.joinError != nil {
		return bridge.ArchivedJoin{}, a.joinError
	}
	return bridge.ArchivedJoin{Conversation: bridge.Conversation{ID: "ch-" + username, Kind: bridge.ConvChannel, Title: "Kênh " + username},
		ByFeature: !a.member}, nil
}

func (a *channelsApp) SearchPublicChannels(_ context.Context, _ bridge.Account, query string) ([]bridge.PublicChannel, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.searched = append(a.searched, query)
	return []bridge.PublicChannel{{Username: "fake_arch_one", Title: "Một"}}, nil
}

func (a *channelsApp) SimilarChannels(context.Context, bridge.Account, string) ([]bridge.PublicChannel, error) {
	return nil, nil
}

func (a *channelsApp) SampleChannel(context.Context, bridge.Account, string, int) ([]bridge.ChannelPost, error) {
	return nil, nil
}

func (e *env) setSync(state string) {
	e.t.Helper()
	if _, err := e.st.Pool().Exec(context.Background(), `UPDATE external_accounts SET sync_state = $2 WHERE id = $1`, e.account, state); err != nil {
		e.t.Fatal(err)
	}
}

func TestJoinArchivedGivesTheChannelItsChatAndLeaveLeavesIt(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	e.fake.Support(feature.Lifecycle, feature.Support{Out: true})
	app := &channelsApp{Fake: e.fake}
	e.adapter = app
	e.setSync(engine.SyncLive)
	eng := e.engine()

	got, err := eng.JoinArchived(ctx, e.owner, "fake_arch_one")
	if err != nil {
		t.Fatal(err)
	}
	chatID := e.chatOf("ch-fake_arch_one")
	if chatID == 0 || got.ChatID != chatID || !got.ByFeature {
		t.Fatalf("joined %+v, chat %d", got, chatID)
	}
	// Joining again (a retry) finds the same chat.
	if again, err := eng.JoinArchived(ctx, e.owner, "fake_arch_one"); err != nil || again.ChatID != chatID {
		t.Fatalf("again %+v %v", again, err)
	}
	if err := eng.LeaveArchived(ctx, e.owner, chatID); err != nil {
		t.Fatal(err)
	}
	if calls := e.fake.LifecycleCalls(); !slices.Equal(calls, []string{"leave:ch-fake_arch_one"}) {
		t.Fatalf("lifecycle %v", calls)
	}
	// Someone else's chat, or a chat that copies no channel, is not left.
	if err := eng.LeaveArchived(ctx, e.owner+1000, chatID); !errors.Is(err, engine.ErrNotFound) {
		t.Fatalf("another owner: %v", err)
	}

	list, err := eng.SearchPublicChannels(ctx, e.owner, "kiến trúc")
	if err != nil || len(list) != 1 || app.searched[0] != "kiến trúc" {
		t.Fatalf("search %+v %v", list, err)
	}
}

func TestJoinArchivedOfAChannelTheOwnerIsIn(t *testing.T) {
	e := newEnv(t)
	app := &channelsApp{Fake: e.fake, member: true}
	e.adapter = app
	e.setSync(engine.SyncLive)
	got, err := e.engine().JoinArchived(context.Background(), e.owner, "fake_arch_two")
	if err != nil || got.ByFeature || got.ChatID == 0 {
		t.Fatalf("got %+v %v", got, err)
	}
}

func TestJoinArchivedNeedsASyncingAccountOfAnAppWithChannels(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	app := &channelsApp{Fake: e.fake}
	e.adapter = app
	if _, err := e.engine().JoinArchived(ctx, e.owner, "fake_arch_one"); !errors.Is(err, engine.ErrSyncOff) || len(app.joins) != 0 {
		t.Fatalf("sync off: %v, joins %v", err, app.joins)
	}
	e.setSync(engine.SyncLive)
	if _, err := e.engine().JoinArchived(ctx, e.owner+1000, "fake_arch_one"); !errors.Is(err, engine.ErrNoPublicChannelsAccount) {
		t.Fatalf("no account: %v", err)
	}
	// An app without public channels (the plain fake, like Zalo) has none to offer.
	e.adapter = nil
	if _, err := e.engine().SearchPublicChannels(ctx, e.owner, "x"); !errors.Is(err, engine.ErrNoPublicChannelsAccount) {
		t.Fatalf("plain app: %v", err)
	}
	// A refused join joins nothing and makes no chat.
	app.joinError = &bridge.RateLimitError{}
	e.adapter = app
	var limit *bridge.RateLimitError
	if _, err := e.engine().JoinArchived(ctx, e.owner, "fake_arch_one"); !errors.As(err, &limit) || e.chatOf("ch-fake_arch_one") != 0 {
		t.Fatalf("flood: %v", err)
	}
}
