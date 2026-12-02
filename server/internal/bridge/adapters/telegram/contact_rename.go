package telegram

import (
	"context"
	"fmt"
	"strconv"

	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"

	"app.local/server/internal/bridge"
)

var _ bridge.ContactRenamer = (*Adapter)(nil)

// RenameContact implements bridge.ContactRenamer with contacts.addContact, which names a
// person in the account's contact list (adding them when they are not in it yet). The
// person is addressed by the access hash the account has seen them with; one the dialog
// list does not show either is refused rather than tried again.
func (a *Adapter) RenameContact(ctx context.Context, acct bridge.Account, participant, name string) error {
	id, err := strconv.ParseInt(participant, 10, 64)
	if err != nil {
		return fmt.Errorf("%w: bad person id %q", bridge.ErrNotAllowed, participant)
	}
	c, release, err := a.acquire(ctx, acct)
	if err != nil {
		return err
	}
	defer release()
	hash, known := c.userHash(id)
	if !known {
		if _, err := c.loadDialogs(ctx); err != nil {
			return err
		}
		if hash, known = c.userHash(id); !known {
			return fmt.Errorf("%w: the person %s has not been seen by this account", bridge.ErrNotAllowed, participant)
		}
	}
	u, err := addContact(ctx, c.live.api(), &tg.InputUser{UserID: id, AccessHash: hash}, name)
	return translateContactRename(c.applyResult(ctx, u, err))
}

// userHash is the access hash of a person the connection has seen.
func (c *conn) userHash(id int64) (int64, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	hash, known := c.hashes[id]
	return hash, known
}

// addContact names user as name in the contact list. The whole name goes in the first
// name, so the person is shown exactly as named. The account's own phone number is never
// shared with the person (add_phone_privacy_exception stays false), and no phone number
// is given for them.
func addContact(ctx context.Context, api *tg.Client, user *tg.InputUser, name string) (tg.UpdatesClass, error) {
	return api.ContactsAddContact(ctx, &tg.ContactsAddContactRequest{
		AddPhonePrivacyException: false,
		ID:                       user,
		FirstName:                name,
		LastName:                 "",
		Phone:                    "",
	})
}

// translateContactRename turns Telegram's refusals of a name or a person into ErrNotAllowed
// (trying again cannot help); a wait or a dead session go the usual way.
func translateContactRename(err error) error {
	if err == nil {
		return nil
	}
	if rpc, ok := tgerr.As(err); ok {
		switch rpc.Type {
		case "FIRSTNAME_INVALID", "LASTNAME_INVALID", "CONTACT_NAME_EMPTY", "CONTACT_ID_INVALID", "USER_ID_INVALID", "PEER_ID_INVALID":
			return fmt.Errorf("%w: %s", bridge.ErrNotAllowed, rpc.Type)
		}
	}
	return translate(err)
}
