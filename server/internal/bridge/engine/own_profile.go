package engine

import (
	"context"
	"fmt"
	"regexp"
	"strings"

	"app.local/server/internal/bridge"
)

// usernameShape is what a username of the other app may be once kept: letters, digits,
// "_" and "." (Telegram's are a subset), at most 64 characters.
var usernameShape = regexp.MustCompile(`^[A-Za-z0-9_.]{1,64}$`)

// recordOwnProfile keeps, once per connection, how the account appears in the other app
// (bridge.OwnProfileReader), so the owner's connection settings name it. A profile the app
// does not give yet is asked for again on the next round; a failure other than a wait the
// app asked for is logged and tried again at the next connection.
func (r *runner) recordOwnProfile(ctx context.Context) error {
	if r.ownProfileDone {
		return nil
	}
	reader, ok := r.adapter.(bridge.OwnProfileReader)
	if !ok {
		r.ownProfileDone = true
		return nil
	}
	p, err := reader.OwnProfile(ctx, r.acct)
	if err != nil {
		if ctx.Err() != nil || isWait(err) {
			return err
		}
		r.ownProfileDone = true
		r.logger.Warn("reading the account's own profile failed; it is tried again at the next connection", "reason", err.Error())
		return nil
	}
	name := strings.TrimSpace(p.Name)
	if name != "" {
		name = cleanName(name)
	}
	username := strings.TrimPrefix(strings.TrimSpace(p.Username), "@")
	if !usernameShape.MatchString(username) {
		username = ""
	}
	if name == "" && username == "" {
		return nil
	}
	r.ownProfileDone = true
	if _, err := r.e.db.pool.Exec(ctx, `
		UPDATE external_accounts SET display_name = $2, username = $3, updated_at = now()
		WHERE id = $1 AND (display_name, username) IS DISTINCT FROM ($2, $3)`,
		r.account.ID, name, username); err != nil {
		return fmt.Errorf("bridge: record own profile: %w", err)
	}
	return nil
}
