package telegram

import (
	"context"
	"strings"

	"app.local/server/internal/bridge"
	"github.com/gotd/td/tg"
)

var _ bridge.OwnProfileReader = (*Adapter)(nil)

// OwnProfile implements bridge.OwnProfileReader: the name and username the logged-in
// account shows in Telegram.
func (a *Adapter) OwnProfile(ctx context.Context, acct bridge.Account) (bridge.OwnProfile, error) {
	c, release, err := a.acquire(ctx, acct)
	if err != nil {
		return bridge.OwnProfile{}, err
	}
	defer release()
	users, err := c.live.api().UsersGetUsers(ctx, []tg.InputUserClass{&tg.InputUserSelf{}})
	if err != nil {
		return bridge.OwnProfile{}, translate(err)
	}
	for _, uc := range users {
		if u, ok := uc.(*tg.User); ok && u.Self {
			return bridge.OwnProfile{Name: strings.TrimSpace(u.FirstName + " " + u.LastName), Username: u.Username}, nil
		}
	}
	return bridge.OwnProfile{}, nil
}
