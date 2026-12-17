package telegram

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/gotd/td/tg"

	"app.local/server/internal/bridge"
)

// MessageReaders implements bridge.ReadersReader with messages.getMessageReadParticipants.
// Telegram answers only for the owner's messages in groups of at most 100 members, for
// about a week, and leaves out people who hide when they read; otherwise the answer is
// ErrReadersHidden. Readers are named from users.getUsers when their access hash is known
// (it is once the members were read); the others keep a placeholder name.
func (a *Adapter) MessageReaders(ctx context.Context, acct bridge.Account, conv, msgID string) ([]bridge.MessageReader, error) {
	id, err := strconv.Atoi(msgID)
	if err != nil {
		return nil, fmt.Errorf("%w: message id %q", bridge.ErrNotAllowed, msgID)
	}
	if !isGroupConv(conv) {
		return nil, bridge.ErrReadersHidden
	}
	c, release, err := a.acquire(ctx, acct)
	if err != nil {
		return nil, err
	}
	defer release()
	peer, err := c.inputPeer(ctx, conv)
	if err != nil {
		return nil, err
	}
	dates, err := c.live.api().MessagesGetMessageReadParticipants(ctx, &tg.MessagesGetMessageReadParticipantsRequest{Peer: peer, MsgID: id})
	if tg.IsChatTooBig(err) || tg.IsMsgTooOld(err) || tg.IsMsgIDInvalid(err) || tg.IsPeerIDInvalid(err) {
		return nil, bridge.ErrReadersHidden
	}
	if err != nil {
		return nil, translate(err)
	}
	return readersOf(dates, c.namedUsers(ctx, dates), c.live.self), nil
}

func isGroupConv(conv string) bool {
	return strings.HasPrefix(conv, prefixChat) || strings.HasPrefix(conv, prefixChannel)
}

// namedUsers asks Telegram who the readers whose access hash is known are. A failure only
// costs the names, so it is not returned.
func (c *conn) namedUsers(ctx context.Context, dates []tg.ReadParticipantDate) map[int64]*tg.User {
	var ask []tg.InputUserClass
	c.mu.Lock()
	for _, d := range dates {
		if hash, ok := c.hashes[d.UserID]; ok {
			ask = append(ask, &tg.InputUser{UserID: d.UserID, AccessHash: hash})
		}
	}
	c.mu.Unlock()
	named := map[int64]*tg.User{}
	if len(ask) == 0 {
		return named
	}
	users, err := c.live.api().UsersGetUsers(ctx, ask)
	if err != nil {
		return named
	}
	for _, raw := range users {
		if u, ok := raw.(*tg.User); ok {
			named[u.ID] = u
		}
	}
	return named
}

// readersOf turns Telegram's answer into readers, the owner left out.
func readersOf(dates []tg.ReadParticipantDate, named map[int64]*tg.User, self int64) []bridge.MessageReader {
	out := make([]bridge.MessageReader, 0, len(dates))
	for _, d := range dates {
		if d.UserID == self {
			continue
		}
		p := bridge.Participant{ID: strconv.FormatInt(d.UserID, 10), Name: "Telegram " + strconv.FormatInt(d.UserID, 10), NameUnknown: true}
		if u, ok := named[d.UserID]; ok {
			p = participantUser(u, self)
		}
		out = append(out, bridge.MessageReader{Participant: p, At: time.Unix(int64(d.Date), 0)})
	}
	return out
}

var _ bridge.ReadersReader = (*Adapter)(nil)
