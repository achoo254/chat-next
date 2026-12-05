package telegram

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/gotd/td/bin"
	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"

	"app.local/server/internal/bridge"
)

// channelAPI answers the calls about public channels as Telegram would and
// records each call in order.
type channelAPI struct {
	calls []bin.Encoder
	// resolved answers contacts.resolveUsername; resolveErr fails it.
	resolved   *tg.ContactsResolvedPeer
	resolveErr error
	found      *tg.ContactsFound
	similar    tg.MessagesChatsClass
	history    tg.MessagesMessagesClass
	// errs fails the call of that type name (as fmt %T of the request).
	errs map[string]error
}

func (a *channelAPI) Invoke(_ context.Context, input bin.Encoder, output bin.Decoder) error {
	a.calls = append(a.calls, input)
	if err := a.errs[fmt.Sprintf("%T", input)]; err != nil {
		return err
	}
	var answer bin.Encoder
	switch input.(type) {
	case *tg.ContactsResolveUsernameRequest:
		if a.resolveErr != nil {
			return a.resolveErr
		}
		answer = a.resolved
	case *tg.ContactsSearchRequest:
		answer = a.found
	case *tg.ChannelsGetChannelRecommendationsRequest:
		answer = a.similar
	case *tg.MessagesGetHistoryRequest:
		answer = a.history
	case *tg.ChannelsJoinChannelRequest:
		answer = &tg.MessagesChatInviteJoinResultOk{Updates: &tg.Updates{Updates: []tg.UpdateClass{}, Users: []tg.UserClass{}, Chats: []tg.ChatClass{}}}
	case *tg.FoldersEditPeerFoldersRequest:
		answer = &tg.Updates{Updates: []tg.UpdateClass{}, Users: []tg.UserClass{}, Chats: []tg.ChatClass{}}
	case *tg.AccountUpdateNotifySettingsRequest:
		answer = &tg.BoolTrue{}
	default:
		return fmt.Errorf("unexpected call %T", input)
	}
	var b bin.Buffer
	if err := answer.Encode(&b); err != nil {
		return err
	}
	return output.Decode(&b)
}

func (a *channelAPI) called(name string) int {
	n := 0
	for _, c := range a.calls {
		if fmt.Sprintf("%T", c) == name {
			n++
		}
	}
	return n
}

func (a *channelAPI) order() []string {
	out := make([]string, len(a.calls))
	for i, c := range a.calls {
		out[i] = fmt.Sprintf("%T", c)
	}
	return out
}

// testChannel is a public broadcast channel with a made-up name.
func testChannel(id int64, username string) *tg.Channel {
	ch := &tg.Channel{ID: id, AccessHash: id * 10, Title: "Kênh " + username, Username: username, Broadcast: true, Left: true,
		Photo: &tg.ChatPhotoEmpty{}}
	ch.SetParticipantsCount(1200)
	return ch
}

func resolvedTo(ch *tg.Channel) *tg.ContactsResolvedPeer {
	return &tg.ContactsResolvedPeer{Peer: &tg.PeerChannel{ChannelID: ch.ID}, Chats: []tg.ChatClass{ch}, Users: []tg.UserClass{}}
}

func TestChannelUsernameReadsNamesAndLinksOnly(t *testing.T) {
	for in, want := range map[string]string{"fake_arch_one": "fake_arch_one", "@fake_arch_one": "fake_arch_one", "https://t.me/fake_arch_one": "fake_arch_one"} {
		if got, err := channelUsername(in); err != nil || got != want {
			t.Errorf("%q: %q %v", in, got, err)
		}
	}
	for _, in := range []string{"", "+84 912 345 678", "a b", "ab"} {
		var bad *bridge.InputError
		if _, err := channelUsername(in); !errors.As(err, &bad) {
			t.Errorf("%q: %v, want an input error", in, err)
		}
	}
}

func TestSearchListsOnlyPublicChannelsAndGroups(t *testing.T) {
	private := &tg.Channel{ID: 3, Title: "Riêng", Broadcast: true, Photo: &tg.ChatPhotoEmpty{}}
	group := &tg.Channel{ID: 4, Title: "Nhóm", Username: "fake_group", Megagroup: true, Photo: &tg.ChatPhotoEmpty{}}
	asks := &tg.Channel{ID: 5, Title: "Duyệt", Username: "fake_asks", Megagroup: true, JoinRequest: true, Photo: &tg.ChatPhotoEmpty{}}
	basic := &tg.Chat{ID: 6, Title: "Nhóm thường", Photo: &tg.ChatPhotoEmpty{}}
	api := &channelAPI{found: &tg.ContactsFound{MyResults: []tg.PeerClass{}, Results: []tg.PeerClass{},
		Chats: []tg.ChatClass{testChannel(1, "fake_arch_one"), private, group, asks, basic, testChannel(1, "fake_arch_one")}, Users: []tg.UserClass{}}}
	got, err := searchPublicChannels(context.Background(), tg.NewClient(api), " kiến trúc ")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0] != (bridge.PublicChannel{Username: "fake_arch_one", Title: "Kênh fake_arch_one", Participants: 1200}) || got[1].Username != "fake_group" {
		t.Fatalf("got %+v", got)
	}
	if req, ok := api.calls[0].(*tg.ContactsSearchRequest); !ok || req.Q != "kiến trúc" {
		t.Fatalf("asked %+v", api.calls[0])
	}
	var bad *bridge.InputError
	if _, err := searchPublicChannels(context.Background(), tg.NewClient(api), "  "); !errors.As(err, &bad) {
		t.Fatalf("empty query: %v", err)
	}
}

func TestSearchListsAtMostTwenty(t *testing.T) {
	chats := []tg.ChatClass{}
	for i := range 30 {
		chats = append(chats, testChannel(int64(i+1), fmt.Sprintf("fake_arch_%02d", i)))
	}
	api := &channelAPI{found: &tg.ContactsFound{MyResults: []tg.PeerClass{}, Results: []tg.PeerClass{}, Chats: chats, Users: []tg.UserClass{}}}
	got, err := searchPublicChannels(context.Background(), tg.NewClient(api), "arch")
	if err != nil || len(got) != maxPublicChannels {
		t.Fatalf("%d %v", len(got), err)
	}
}

func TestSimilarChannelsLeaveTheChannelItselfOut(t *testing.T) {
	ch := testChannel(1, "fake_arch_one")
	api := &channelAPI{resolved: resolvedTo(ch),
		similar: &tg.MessagesChats{Chats: []tg.ChatClass{testChannel(1, "fake_arch_one"), testChannel(2, "fake_arch_two")}}}
	got, err := similarChannels(context.Background(), tg.NewClient(api), "fake_arch_one")
	if err != nil || len(got) != 1 || got[0].Username != "fake_arch_two" {
		t.Fatalf("got %+v %v", got, err)
	}
	if api.called("*tg.ChannelsJoinChannelRequest") != 0 {
		t.Fatal("a recommendation joined")
	}
}

func TestResolvingRefusesWhatIsNoPublicChannel(t *testing.T) {
	ctx := context.Background()
	user := &tg.ContactsResolvedPeer{Peer: &tg.PeerUser{UserID: 9}, Chats: []tg.ChatClass{}, Users: []tg.UserClass{&tg.User{ID: 9}}}
	private := &tg.Channel{ID: 3, Title: "Riêng", Broadcast: true, Photo: &tg.ChatPhotoEmpty{}}
	for name, api := range map[string]*channelAPI{
		"a person":  {resolved: user},
		"private":   {resolved: resolvedTo(private)},
		"nobody":    {resolveErr: tgerr.New(400, "USERNAME_NOT_OCCUPIED")},
		"not given": {resolved: &tg.ContactsResolvedPeer{Peer: &tg.PeerChannel{ChannelID: 8}, Chats: []tg.ChatClass{}, Users: []tg.UserClass{}}},
	} {
		if _, err := resolvePublicChannel(ctx, tg.NewClient(api), "fake_arch_one"); !errors.Is(err, bridge.ErrNoSuchChannel) {
			t.Errorf("%s: %v, want ErrNoSuchChannel", name, err)
		}
	}
}

func TestSampleReadsTextNewestFirstWithoutJoining(t *testing.T) {
	ch := testChannel(1, "fake_arch_one")
	at := func(min int) int { return int(time.Date(2026, 12, 1, 3, min, 0, 0, time.UTC).Unix()) }
	api := &channelAPI{resolved: resolvedTo(ch), history: &tg.MessagesChannelMessages{Messages: []tg.MessageClass{
		&tg.Message{ID: 3, Date: at(3), Message: "Bài mới", PeerID: &tg.PeerChannel{ChannelID: 1}},
		&tg.Message{ID: 2, Date: at(2), Message: "", PeerID: &tg.PeerChannel{ChannelID: 1}},
		&tg.MessageService{ID: 1, Date: at(1), PeerID: &tg.PeerChannel{ChannelID: 1}, Action: &tg.MessageActionChannelCreate{Title: "x"}},
		&tg.Message{ID: 0, Date: at(0), Message: "Bài cũ", PeerID: &tg.PeerChannel{ChannelID: 1}},
	}, Chats: []tg.ChatClass{}, Users: []tg.UserClass{}}}
	got, err := sampleChannel(context.Background(), tg.NewClient(api), "fake_arch_one", 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].Text != "Bài mới" || got[1].Text != "Bài cũ" || !got[0].Date.Equal(time.Unix(int64(at(3)), 0)) {
		t.Fatalf("got %+v", got)
	}
	if req, ok := api.calls[1].(*tg.MessagesGetHistoryRequest); !ok || req.Limit != 10 {
		t.Fatalf("asked %+v", api.calls[1])
	}
	if api.called("*tg.ChannelsJoinChannelRequest") != 0 || len(api.calls) != 2 {
		t.Fatalf("calls %v", api.order())
	}
	var bad *bridge.InputError
	for _, limit := range []int{0, 31} {
		if _, err := sampleChannel(context.Background(), tg.NewClient(api), "fake_arch_one", limit); !errors.As(err, &bad) {
			t.Errorf("limit %d: %v", limit, err)
		}
	}
}

func TestSearchFloodWaitIsARateLimit(t *testing.T) {
	api := &channelAPI{errs: map[string]error{"*tg.ContactsSearchRequest": tgerr.New(420, "FLOOD_WAIT_30")}}
	_, err := searchPublicChannels(context.Background(), tg.NewClient(api), "arch")
	var limit *bridge.RateLimitError
	if !errors.As(err, &limit) || limit.RetryAfter != 30*time.Second {
		t.Fatalf("got %v", err)
	}
}
