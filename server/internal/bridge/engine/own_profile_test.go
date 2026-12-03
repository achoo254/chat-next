package engine_test

import (
	"context"
	"sync"
	"testing"
	"time"

	"app.local/server/internal/bridge"
	"app.local/server/internal/bridge/contracttest"
)

// ownProfileFake is the fake app that tells how its account appears there.
type ownProfileFake struct {
	*contracttest.Fake
	mu      sync.Mutex
	profile bridge.OwnProfile
}

func (f *ownProfileFake) OwnProfile(context.Context, bridge.Account) (bridge.OwnProfile, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.profile, nil
}

func (f *ownProfileFake) set(p bridge.OwnProfile) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.profile = p
}

// TestTheAccountIsNamedAsItAppearsInTheApp: the name and username the app gives the signed-in
// account are kept on it and listed to the owner; nothing is kept while the app gives none, and
// a name that does not fit a username is left out.
func TestTheAccountIsNamedAsItAppearsInTheApp(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	app := &ownProfileFake{Fake: e.fake}
	e.adapter = app
	eng := e.start()
	named := func() (string, string) {
		t.Helper()
		accounts, err := eng.Accounts(ctx, e.owner)
		if err != nil || len(accounts) != 1 {
			t.Fatalf("accounts = %+v, %v; want one", accounts, err)
		}
		return accounts[0].Name, accounts[0].Username
	}
	time.Sleep(200 * time.Millisecond) // several rounds at 30 ms with no profile yet
	if name, username := named(); name != "" || username != "" {
		t.Fatalf("named %q @%q before the app said anything", name, username)
	}

	// The app answers on a later round of the same connection.
	app.set(bridge.OwnProfile{Name: "  Hoàn\x00 Đạt ", Username: "@hoan_dat"})
	e.eventually(func() bool { name, _ := named(); return name != "" }, func() string { return "the account was never named" })
	if name, username := named(); name != "Hoàn Đạt" || username != "hoan_dat" {
		t.Fatalf("named %q @%q; want the cleaned name and the username without @", name, username)
	}

	// A new name shows at the next connection; a username that is not one is dropped.
	app.set(bridge.OwnProfile{Name: "Đạt", Username: "not a username"})
	e.start()
	e.eventually(func() bool { name, _ := named(); return name == "Đạt" }, func() string { return "the new name did not show after reconnecting" })
	if _, username := named(); username != "" {
		t.Fatalf("username = %q; want none", username)
	}
}
