package telegram

import (
	"context"
	"fmt"
	"regexp"
	"strings"

	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"

	"app.local/server/internal/bridge"
)

var _ bridge.PersonFinder = (*Adapter)(nil)

// usernamePattern is what Telegram accepts as a username: 4 to 32 letters, digits and
// underscores, starting with a letter (collectible names of 4 letters included).
var usernamePattern = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]{3,31}$`)

// localPrefix is the country code a number written without one is taken in: the owners
// of this Chat write Vietnamese numbers as 09…, which Telegram knows as 849….
const localPrefix = "84"

// handle is what the owner typed to find a person: a username or a phone number (digits
// only, with the country code).
type handle struct {
	username string
	phone    string
}

// parseHandle reads "@name", "name", "t.me/name", "https://t.me/name", "+84 912 345 678"
// or "0912345678". Anything else is an *bridge.InputError the page shows as it is.
func parseHandle(query string) (handle, error) {
	q := strings.TrimSpace(query)
	if phone, ok := phoneOf(q); ok {
		return handle{phone: phone}, nil
	}
	for _, prefixes := range [][]string{{"https://", "http://"}, {"www."}, {"t.me/", "telegram.me/", "telegram.dog/"}} {
		for _, prefix := range prefixes {
			if len(q) > len(prefix) && strings.EqualFold(q[:len(prefix)], prefix) {
				q = q[len(prefix):]
				break
			}
		}
	}
	q = strings.TrimSuffix(strings.TrimPrefix(q, "@"), "/")
	if usernamePattern.MatchString(q) {
		return handle{username: q}, nil
	}
	return handle{}, &bridge.InputError{Message: "bad_handle: type a username (@name) or a phone number"}
}

// phoneOf reads a phone number written with spaces, dots, dashes or brackets. A number
// with "+" or "00" in front carries its country code; one with a single 0 in front is
// local (localPrefix).
func phoneOf(q string) (string, bool) {
	if q == "" {
		return "", false
	}
	var digits strings.Builder
	for i, r := range q {
		switch {
		case r >= '0' && r <= '9':
			digits.WriteRune(r)
		case r == '+' && i == 0:
		case r == ' ' || r == '.' || r == '-' || r == '(' || r == ')':
		default:
			return "", false
		}
	}
	d := digits.String()
	switch {
	case strings.HasPrefix(q, "+"):
	case strings.HasPrefix(d, "00"):
		d = d[2:]
	case strings.HasPrefix(d, "0"):
		d = localPrefix + d[1:]
	}
	if len(d) < 8 || len(d) > 15 {
		return "", false
	}
	return d, true
}

// FindPerson implements bridge.PersonFinder with contacts.resolveUsername or
// contacts.resolvePhone. The access hash of the person found is kept, so adding them to a
// group works next. A username of a group, a channel or the account itself is nobody to add.
func (a *Adapter) FindPerson(ctx context.Context, acct bridge.Account, query string) (bridge.Participant, error) {
	h, err := parseHandle(query)
	if err != nil {
		return bridge.Participant{}, err
	}
	c, release, err := a.acquire(ctx, acct)
	if err != nil {
		return bridge.Participant{}, err
	}
	defer release()
	var res *tg.ContactsResolvedPeer
	if h.phone != "" {
		res, err = c.live.api().ContactsResolvePhone(ctx, h.phone)
	} else {
		res, err = c.live.api().ContactsResolveUsername(ctx, &tg.ContactsResolveUsernameRequest{Username: h.username})
	}
	if err != nil {
		return bridge.Participant{}, translateFind(err)
	}
	c.rememberUsers(res.Users)
	return personOf(res, c.live.self)
}

// personOf is the user a resolved peer names.
func personOf(res *tg.ContactsResolvedPeer, self int64) (bridge.Participant, error) {
	peer, ok := res.Peer.(*tg.PeerUser)
	if !ok {
		return bridge.Participant{}, fmt.Errorf("%w: that is a group or a channel", bridge.ErrNoSuchPerson)
	}
	for _, raw := range res.Users {
		u, ok := raw.(*tg.User)
		if !ok || u.ID != peer.UserID {
			continue
		}
		if u.Deleted || u.ID == self {
			break
		}
		return participantUser(u, self), nil
	}
	return bridge.Participant{}, bridge.ErrNoSuchPerson
}

// translateFind turns Telegram's "nobody by that name or number" into ErrNoSuchPerson.
func translateFind(err error) error {
	if rpc, ok := tgerr.As(err); ok {
		switch rpc.Type {
		case "USERNAME_NOT_OCCUPIED", "USERNAME_INVALID", "PHONE_NOT_OCCUPIED", "PHONE_NUMBER_INVALID":
			return fmt.Errorf("%w: %s", bridge.ErrNoSuchPerson, rpc.Type)
		}
	}
	return translate(err)
}
