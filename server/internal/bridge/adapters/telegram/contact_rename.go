package telegram

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"

	"app.local/server/internal/bridge"
)

var _ bridge.ContactRenamer = (*Adapter)(nil)

// dialogsReloadGap is how long naming contacts waits before reading the whole dialog list
// again to find someone: a batch of names must not read it once per name.
const dialogsReloadGap = 10 * time.Minute

// RenameContact implements bridge.ContactRenamer with contacts.addContact, which names a
// person in the account's contact list (adding them when they are not in it yet). The
// person is addressed by the access hash the account has seen them with (renameTarget);
// one it cannot find is refused rather than tried again.
func (a *Adapter) RenameContact(ctx context.Context, acct bridge.Account, conv, participant, name string) error {
	id, err := strconv.ParseInt(participant, 10, 64)
	if err != nil {
		return fmt.Errorf("%w: bad person id %q", bridge.ErrNotAllowed, participant)
	}
	c, release, err := a.acquire(ctx, acct)
	if err != nil {
		return err
	}
	defer release()
	user, err := c.renameTarget(ctx, conv, id)
	if err != nil {
		return err
	}
	u, err := addContact(ctx, c.live.api(), user, name)
	return translateContactRename(c.applyResult(ctx, u, err))
}

// renameTarget finds the person to name: from the hashes the connection has seen, then from
// conv (the chat the name rides on, usually one the person is in: their private chat, or a
// group whose members are read), and only then, at most once per dialogsReloadGap, from the
// whole dialog list.
func (c *conn) renameTarget(ctx context.Context, conv string, id int64) (*tg.InputUser, error) {
	if hash, known := c.userHash(id); known {
		return &tg.InputUser{UserID: id, AccessHash: hash}, nil
	}
	if u, err := c.userFromConv(ctx, conv, id); u != nil || err != nil {
		return u, err
	}
	if c.mayReloadDialogs() {
		if _, err := c.loadDialogs(ctx); err != nil {
			return nil, err
		}
		if hash, known := c.userHash(id); known {
			return &tg.InputUser{UserID: id, AccessHash: hash}, nil
		}
		if u, err := c.userFromConv(ctx, conv, id); u != nil || err != nil {
			return u, err
		}
	}
	return nil, fmt.Errorf("%w: the person %d has not been seen by this account", bridge.ErrNotAllowed, id)
}

// userFromConv looks for person id in conv, if its peer is known without reading the
// dialog list: the private chat with them carries their hash, a group's member list
// those of its members. A wait or a dead session is returned; any other failure to read
// the members only means the person was not found there.
func (c *conn) userFromConv(ctx context.Context, conv string, id int64) (*tg.InputUser, error) {
	peer := c.cachedPeer(conv)
	switch p := peer.(type) {
	case nil:
		return nil, nil
	case *tg.InputPeerUser:
		if p.UserID == id {
			return &tg.InputUser{UserID: id, AccessHash: p.AccessHash}, nil
		}
		return nil, nil
	}
	if _, _, err := c.listMembers(ctx, peer); err != nil {
		var limit *bridge.RateLimitError
		if errors.As(err, &limit) || errors.Is(err, bridge.ErrSessionRevoked) {
			return nil, err
		}
		return nil, nil
	}
	if hash, known := c.userHash(id); known {
		return &tg.InputUser{UserID: id, AccessHash: hash}, nil
	}
	return nil, nil
}

// cachedPeer is the peer of conv when it is known without reading the dialog list.
func (c *conn) cachedPeer(conv string) tg.InputPeerClass {
	c.mu.Lock()
	p := c.peers[conv]
	c.mu.Unlock()
	if p != nil {
		return p
	}
	if raw, ok := strings.CutPrefix(conv, prefixChat); ok {
		if id, err := strconv.ParseInt(raw, 10, 64); err == nil {
			return &tg.InputPeerChat{ChatID: id}
		}
	}
	return nil
}

// mayReloadDialogs reports whether naming a contact may read the whole dialog list now,
// and if so counts this as the read of the window.
func (c *conn) mayReloadDialogs() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	last := c.dialogsAt
	if c.renameReloadAt.After(last) {
		last = c.renameReloadAt
	}
	if !last.IsZero() && time.Since(last) < dialogsReloadGap {
		return false
	}
	c.renameReloadAt = time.Now()
	return true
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
