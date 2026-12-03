package zalo

import (
	"context"
	"testing"

	"app.local/server/internal/bridge"
)

func TestOwnProfileReadsTheAccountsDisplayName(t *testing.T) {
	z := newZaloSim(t)
	z.ownName = "  Hoàn Đạt  "
	a, _, _ := simAccount(t, z, false)
	got, err := a.OwnProfile(context.Background(), testAccount)
	if err != nil || got != (bridge.OwnProfile{Name: "Hoàn Đạt"}) {
		t.Fatalf("OwnProfile = %+v, %v; want the trimmed display name and no username", got, err)
	}
}

func TestOwnProfileThatZaloDoesNotGiveIsNothing(t *testing.T) {
	z := newZaloSim(t)
	z.ownName = "!fail"
	a, _, _ := simAccount(t, z, false)
	if got, err := a.OwnProfile(context.Background(), testAccount); err != nil || got != (bridge.OwnProfile{}) {
		t.Fatalf("OwnProfile = %+v, %v; want nothing and no error, so the engine asks again", got, err)
	}
	b, _ := newTestAdapter(t, &fakeRunner{})
	if got, err := b.OwnProfile(context.Background(), testAccount); err != nil || got != (bridge.OwnProfile{}) {
		t.Fatalf("OwnProfile without a sidecar = %+v, %v; want nothing and no error", got, err)
	}
}
