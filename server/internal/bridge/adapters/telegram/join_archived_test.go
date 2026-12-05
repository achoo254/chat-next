package telegram

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"

	"app.local/server/internal/bridge"
)

func TestJoinArchivedJoinsThenArchivesThenMutes(t *testing.T) {
	ch := testChannel(7, "fake_arch_one")
	api := &channelAPI{resolved: resolvedTo(ch)}
	out, peer, err := joinArchived(context.Background(), tg.NewClient(api), "fake_arch_one")
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"*tg.ContactsResolveUsernameRequest", "*tg.ChannelsJoinChannelRequest", "*tg.FoldersEditPeerFoldersRequest", "*tg.AccountUpdateNotifySettingsRequest"}
	if !slices.Equal(api.order(), want) {
		t.Fatalf("calls %v, want %v", api.order(), want)
	}
	if !out.ByFeature || out.Conversation.ID != "channel:7" || out.Conversation.Kind != bridge.ConvChannel || out.Conversation.Ref != "70" ||
		peer == nil || peer.ChannelID != 7 || peer.AccessHash != 70 {
		t.Fatalf("got %+v %+v", out, peer)
	}
	join := api.calls[1].(*tg.ChannelsJoinChannelRequest)
	if in, ok := join.Channel.(*tg.InputChannel); !ok || in.ChannelID != 7 || in.AccessHash != 70 {
		t.Fatalf("joined %+v", join.Channel)
	}
	folders := api.calls[2].(*tg.FoldersEditPeerFoldersRequest)
	if len(folders.FolderPeers) != 1 || folders.FolderPeers[0].FolderID != 1 {
		t.Fatalf("folders %+v", folders)
	}
	mute := api.calls[3].(*tg.AccountUpdateNotifySettingsRequest)
	if mute.Settings.MuteUntil != muteForever {
		t.Fatalf("mute %+v", mute.Settings)
	}
	if p, ok := mute.Peer.(*tg.InputNotifyPeer); !ok || p.Peer.(*tg.InputPeerChannel).ChannelID != 7 {
		t.Fatalf("muted %+v", mute.Peer)
	}
}

// A channel the owner is in already is theirs: it is not archived, muted or
// counted as joined by the feature (so it is never left).
func TestJoinArchivedLeavesAChannelTheOwnerIsInAlone(t *testing.T) {
	ch := testChannel(7, "fake_arch_one")
	ch.Left = false
	api := &channelAPI{resolved: resolvedTo(ch)}
	out, _, err := joinArchived(context.Background(), tg.NewClient(api), "fake_arch_one")
	if err != nil || out.ByFeature || out.Conversation.ID != "channel:7" || len(api.calls) != 1 {
		t.Fatalf("got %+v %v, calls %v", out, err, api.order())
	}
	// Telegram says so only at the join.
	api = &channelAPI{resolved: resolvedTo(testChannel(7, "fake_arch_one")),
		errs: map[string]error{"*tg.ChannelsJoinChannelRequest": tgerr.New(400, "USER_ALREADY_PARTICIPANT")}}
	out, _, err = joinArchived(context.Background(), tg.NewClient(api), "fake_arch_one")
	if err != nil || out.ByFeature || out.Conversation.ID != "channel:7" || api.called("*tg.FoldersEditPeerFoldersRequest") != 0 ||
		api.called("*tg.AccountUpdateNotifySettingsRequest") != 0 {
		t.Fatalf("got %+v %v, calls %v", out, err, api.order())
	}
}

func TestJoinArchivedFloodWaitJoinsNothing(t *testing.T) {
	api := &channelAPI{resolved: resolvedTo(testChannel(7, "fake_arch_one")),
		errs: map[string]error{"*tg.ChannelsJoinChannelRequest": tgerr.New(420, "FLOOD_WAIT_600")}}
	out, _, err := joinArchived(context.Background(), tg.NewClient(api), "fake_arch_one")
	var limit *bridge.RateLimitError
	if !errors.As(err, &limit) || out.Conversation.ID != "" || api.called("*tg.FoldersEditPeerFoldersRequest") != 0 {
		t.Fatalf("got %+v %v", out, err)
	}
}

func TestJoinArchivedRefusesAPrivateOrApprovalGroup(t *testing.T) {
	api := &channelAPI{resolved: resolvedTo(testChannel(7, "fake_arch_one")),
		errs: map[string]error{"*tg.ChannelsJoinChannelRequest": tgerr.New(400, "INVITE_REQUEST_SENT")}}
	if out, _, err := joinArchived(context.Background(), tg.NewClient(api), "fake_arch_one"); !errors.Is(err, bridge.ErrNoSuchChannel) || out.Conversation.ID != "" {
		t.Fatalf("got %+v %v", out, err)
	}
	private := &tg.Channel{ID: 3, Title: "Riêng", Broadcast: true, Left: true, Photo: &tg.ChatPhotoEmpty{}}
	api = &channelAPI{resolved: resolvedTo(private)}
	if _, _, err := joinArchived(context.Background(), tg.NewClient(api), "fake_arch_one"); !errors.Is(err, bridge.ErrNoSuchChannel) || len(api.calls) != 1 {
		t.Fatalf("private: %v, calls %v", err, api.order())
	}
}

// A join that went through is returned even when archiving it failed, so the
// feature still knows it joined (and may leave) the channel.
func TestJoinArchivedReturnsAJoinWhoseArchiveFailed(t *testing.T) {
	api := &channelAPI{resolved: resolvedTo(testChannel(7, "fake_arch_one")),
		errs: map[string]error{"*tg.FoldersEditPeerFoldersRequest": tgerr.New(400, "FOLDER_ID_INVALID")}}
	out, _, err := joinArchived(context.Background(), tg.NewClient(api), "fake_arch_one")
	if err == nil || !out.ByFeature || out.Conversation.ID != "channel:7" {
		t.Fatalf("got %+v %v", out, err)
	}
}

func TestAJoinIsNeverRepeatedAfterAnInternalError(t *testing.T) {
	if !onceOnly(&tg.ChannelsJoinChannelRequest{}) {
		t.Fatal("a join is repeated blindly")
	}
}
