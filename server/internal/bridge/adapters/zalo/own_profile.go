package zalo

import (
	"context"
	"strings"

	"app.local/server/internal/bridge"
)

var _ bridge.OwnProfileReader = (*Adapter)(nil)

// OwnProfile implements bridge.OwnProfileReader: the display name the signed-in account
// shows in Zalo, read by the account's listening sidecar (src/entry.mjs own_profile). Zalo
// has no username to give. Nothing is known while the account is not listening, or when
// the read fails: the engine asks again later.
func (a *Adapter) OwnProfile(ctx context.Context, acct bridge.Account) (bridge.OwnProfile, error) {
	side := a.sidecarOf(acct.ID)
	if side == nil {
		return bridge.OwnProfile{}, nil
	}
	ev, err := side.request(ctx, command{Cmd: cmdOwnProfile, ID: a.nextRequestID()}, groupInfoAnswer)
	if ctx.Err() != nil {
		return bridge.OwnProfile{}, ctx.Err()
	}
	if err != nil || ev.Ev != evOwnProfile {
		a.logger.Warn("zalo own profile not read", "event", safeCode(ev.Ev))
		return bridge.OwnProfile{}, nil
	}
	return bridge.OwnProfile{Name: strings.TrimSpace(ev.DisplayName)}, nil
}
