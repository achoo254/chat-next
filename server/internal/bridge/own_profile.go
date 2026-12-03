package bridge

import "context"

// OwnProfile is how the signed-in account appears in the other app: its display name and,
// where the app has them, its username (without "@").
type OwnProfile struct {
	Name     string
	Username string
}

// OwnProfileReader is implemented by an adapter that can read the signed-in account's own
// profile. The engine reads it once per connection and keeps it on the account, so the
// owner's connection settings name each account by the name the other app shows. A zero
// profile with no error means the app did not say yet; it is asked again on the next round.
type OwnProfileReader interface {
	OwnProfile(ctx context.Context, acct Account) (OwnProfile, error)
}
