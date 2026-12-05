package telegram

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"

	"app.local/server/internal/bridge"
)

// Looking for public channels and reading them without joining (ADR 0042).
// Nothing here joins, writes or sends: contacts.search,
// channels.getChannelRecommendations, contacts.resolveUsername and
// messages.getHistory of a public channel only read.

var _ bridge.PublicChannelReader = (*Adapter)(nil)

const (
	// maxPublicChannels is the most channels one search or recommendation lists.
	maxPublicChannels = 20
	// maxSamplePosts is the most posts one sample reads.
	maxSamplePosts = 30
	// searchAsk is how many peers a search asks Telegram for: people and
	// private chats among them are left out.
	searchAsk = 50
	// maxSearchRunes bounds a search query.
	maxSearchRunes = 64
)

// channelUsername reads a channel's public name as the owner or the machine
// gives it: "name", "@name" or a t.me link. A phone number or anything else
// is an *bridge.InputError.
func channelUsername(raw string) (string, error) {
	h, err := parseHandle(raw)
	if err != nil || h.username == "" {
		return "", &bridge.InputError{Message: "bad_username: give the channel's public name (@name or t.me/name)"}
	}
	return h.username, nil
}

// publicName is the public name of a channel or supergroup, "" for a private
// one. A channel with several names shows its first active one.
func publicName(ch *tg.Channel) string {
	if ch.Username != "" {
		return ch.Username
	}
	for _, u := range ch.Usernames {
		if u.Active && u.Username != "" {
			return u.Username
		}
	}
	return ""
}

// isPublicChannel is a broadcast channel or a public supergroup the account
// may read without being asked in (no join request).
func isPublicChannel(ch *tg.Channel) bool {
	return (ch.Broadcast || ch.Megagroup) && publicName(ch) != "" && !ch.JoinRequest
}

// publicChannelsOf lists the public channels and groups among chats, in the
// order given, each once, without skip, at most maxPublicChannels.
func publicChannelsOf(chats []tg.ChatClass, skip int64) []bridge.PublicChannel {
	out := []bridge.PublicChannel{}
	seen := map[int64]bool{}
	for _, raw := range chats {
		ch, ok := raw.(*tg.Channel)
		if !ok || ch.ID == skip || seen[ch.ID] || !isPublicChannel(ch) {
			continue
		}
		seen[ch.ID] = true
		count, _ := ch.GetParticipantsCount()
		out = append(out, bridge.PublicChannel{Username: publicName(ch), Title: ch.Title, Participants: count})
		if len(out) == maxPublicChannels {
			break
		}
	}
	return out
}

// channelConversation is a public channel as ListConversations lists it: its
// Ref is the access hash ConversationGone asks with.
func channelConversation(ch *tg.Channel) bridge.Conversation {
	kind := bridge.ConvGroup
	if ch.Broadcast {
		kind = bridge.ConvChannel
	}
	return bridge.Conversation{ID: prefixChannel + strconv.FormatInt(ch.ID, 10), Kind: kind, Title: ch.Title,
		Forum: ch.Forum && !ch.Broadcast, Ref: strconv.FormatInt(ch.AccessHash, 10)}
}

// resolvePublicChannel finds the public channel or group of username. A name
// of nobody, of a person or bot, or of a private channel is ErrNoSuchChannel.
func resolvePublicChannel(ctx context.Context, api *tg.Client, username string) (*tg.Channel, error) {
	res, err := api.ContactsResolveUsername(ctx, &tg.ContactsResolveUsernameRequest{Username: username})
	if err != nil {
		if rpc, ok := tgerr.As(err); ok {
			switch rpc.Type {
			case "USERNAME_NOT_OCCUPIED", "USERNAME_INVALID":
				return nil, fmt.Errorf("%w: %s", bridge.ErrNoSuchChannel, rpc.Type)
			}
		}
		return nil, translate(err)
	}
	peer, ok := res.Peer.(*tg.PeerChannel)
	if !ok {
		return nil, fmt.Errorf("%w: that is a person or a bot", bridge.ErrNoSuchChannel)
	}
	for _, raw := range res.Chats {
		if ch, ok := raw.(*tg.Channel); ok && ch.ID == peer.ChannelID {
			if !isPublicChannel(ch) {
				return nil, fmt.Errorf("%w: not public", bridge.ErrNoSuchChannel)
			}
			return ch, nil
		}
	}
	return nil, bridge.ErrNoSuchChannel
}

func searchPublicChannels(ctx context.Context, api *tg.Client, query string) ([]bridge.PublicChannel, error) {
	q := strings.TrimSpace(query)
	if q == "" || utf8.RuneCountInString(q) > maxSearchRunes {
		return nil, &bridge.InputError{Message: fmt.Sprintf("bad_query: give 1 to %d characters", maxSearchRunes)}
	}
	res, err := api.ContactsSearch(ctx, &tg.ContactsSearchRequest{Q: q, Limit: searchAsk})
	if err != nil {
		if rpc, ok := tgerr.As(err); ok && (rpc.Type == "QUERY_TOO_SHORT" || rpc.Type == "SEARCH_QUERY_EMPTY") {
			return nil, &bridge.InputError{Message: "bad_query: the query is too short"}
		}
		return nil, translate(err)
	}
	return publicChannelsOf(res.Chats, 0), nil
}

func similarChannels(ctx context.Context, api *tg.Client, username string) ([]bridge.PublicChannel, error) {
	ch, err := resolvePublicChannel(ctx, api, username)
	if err != nil {
		return nil, err
	}
	res, err := api.ChannelsGetChannelRecommendations(ctx, &tg.ChannelsGetChannelRecommendationsRequest{
		Channel: &tg.InputChannel{ChannelID: ch.ID, AccessHash: ch.AccessHash},
	})
	if err != nil {
		return nil, translate(err)
	}
	return publicChannelsOf(res.GetChats(), ch.ID), nil
}

func sampleChannel(ctx context.Context, api *tg.Client, username string, limit int) ([]bridge.ChannelPost, error) {
	if limit < 1 || limit > maxSamplePosts {
		return nil, &bridge.InputError{Message: fmt.Sprintf("bad_limit: limit must be 1 to %d", maxSamplePosts)}
	}
	ch, err := resolvePublicChannel(ctx, api, username)
	if err != nil {
		return nil, err
	}
	res, err := api.MessagesGetHistory(ctx, &tg.MessagesGetHistoryRequest{
		Peer: &tg.InputPeerChannel{ChannelID: ch.ID, AccessHash: ch.AccessHash}, Limit: limit,
	})
	if err != nil {
		return nil, translate(err)
	}
	out := []bridge.ChannelPost{}
	for _, m := range messagesOf(res) {
		if strings.TrimSpace(m.Message) == "" {
			continue
		}
		out = append(out, bridge.ChannelPost{Date: time.Unix(int64(m.Date), 0).UTC(), Text: m.Message})
		if len(out) == limit {
			break
		}
	}
	return out, nil
}

// SearchPublicChannels implements bridge.PublicChannelReader with contacts.search.
func (a *Adapter) SearchPublicChannels(ctx context.Context, acct bridge.Account, query string) ([]bridge.PublicChannel, error) {
	c, release, err := a.acquire(ctx, acct)
	if err != nil {
		return nil, err
	}
	defer release()
	return searchPublicChannels(ctx, c.live.api(), query)
}

// SimilarChannels implements bridge.PublicChannelReader with
// channels.getChannelRecommendations.
func (a *Adapter) SimilarChannels(ctx context.Context, acct bridge.Account, username string) ([]bridge.PublicChannel, error) {
	name, err := channelUsername(username)
	if err != nil {
		return nil, err
	}
	c, release, err := a.acquire(ctx, acct)
	if err != nil {
		return nil, err
	}
	defer release()
	return similarChannels(ctx, c.live.api(), name)
}

// SampleChannel implements bridge.PublicChannelReader with messages.getHistory
// of the public channel, which needs no membership.
func (a *Adapter) SampleChannel(ctx context.Context, acct bridge.Account, username string, limit int) ([]bridge.ChannelPost, error) {
	name, err := channelUsername(username)
	if err != nil {
		return nil, err
	}
	c, release, err := a.acquire(ctx, acct)
	if err != nil {
		return nil, err
	}
	defer release()
	return sampleChannel(ctx, c.live.api(), name, limit)
}
