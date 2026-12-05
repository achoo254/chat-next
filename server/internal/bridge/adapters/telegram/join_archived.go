package telegram

import (
	"context"
	"fmt"

	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"

	"app.local/server/internal/bridge"
)

var _ bridge.ArchivedJoiner = (*Adapter)(nil)

// archiveFolder is Telegram's folder of archived chats.
const archiveFolder = 1

// joinArchived joins the public channel or group username, moves it to the
// archive and mutes it for good. A channel the account is in already is left
// exactly as the owner has it (ByFeature false), so it is never archived,
// muted, or later left by this feature. peer addresses the channel.
func joinArchived(ctx context.Context, api *tg.Client, username string) (out bridge.ArchivedJoin, peer *tg.InputPeerChannel, err error) {
	ch, err := resolvePublicChannel(ctx, api, username)
	if err != nil {
		return bridge.ArchivedJoin{}, nil, err
	}
	conv := channelConversation(ch)
	peer = &tg.InputPeerChannel{ChannelID: ch.ID, AccessHash: ch.AccessHash}
	if !ch.Left {
		return bridge.ArchivedJoin{Conversation: conv}, peer, nil
	}
	res, err := api.ChannelsJoinChannel(ctx, &tg.InputChannel{ChannelID: ch.ID, AccessHash: ch.AccessHash})
	if err != nil {
		if rpc, ok := tgerr.As(err); ok {
			switch rpc.Type {
			case "USER_ALREADY_PARTICIPANT":
				return bridge.ArchivedJoin{Conversation: conv}, peer, nil
			case "INVITE_REQUEST_SENT":
				// The group asks its admins first: not a channel anyone can read.
				return bridge.ArchivedJoin{}, nil, fmt.Errorf("%w: joining needs an admin's approval", bridge.ErrNoSuchChannel)
			}
		}
		return bridge.ArchivedJoin{}, nil, translate(err)
	}
	if _, ok := res.(*tg.MessagesChatInviteJoinResultOk); !ok {
		// The channel asks a bot first (a web view to pass): not joined.
		return bridge.ArchivedJoin{}, nil, fmt.Errorf("%w: joining needs a bot's check", bridge.ErrNotAllowed)
	}
	out = bridge.ArchivedJoin{Conversation: conv, ByFeature: true}
	if _, err := api.FoldersEditPeerFolders(ctx, []tg.InputFolderPeer{{Peer: peer, FolderID: archiveFolder}}); err != nil {
		return out, peer, fmt.Errorf("telegram: archive the joined channel: %w", translate(err))
	}
	if _, err := api.AccountUpdateNotifySettings(ctx, &tg.AccountUpdateNotifySettingsRequest{
		Peer: &tg.InputNotifyPeer{Peer: peer}, Settings: tg.InputPeerNotifySettings{MuteUntil: muteForever},
	}); err != nil {
		return out, peer, fmt.Errorf("telegram: mute the joined channel: %w", translate(err))
	}
	return out, peer, nil
}

// JoinArchived implements bridge.ArchivedJoiner. The channel's peer is kept, so
// leaving it later (LeaveGroup) needs no new read of the dialog list.
func (a *Adapter) JoinArchived(ctx context.Context, acct bridge.Account, username string) (bridge.ArchivedJoin, error) {
	name, err := channelUsername(username)
	if err != nil {
		return bridge.ArchivedJoin{}, err
	}
	c, release, err := a.acquire(ctx, acct)
	if err != nil {
		return bridge.ArchivedJoin{}, err
	}
	defer release()
	out, peer, err := joinArchived(ctx, c.live.api(), name)
	if out.Conversation.ID != "" && peer != nil {
		c.mu.Lock()
		c.peers[out.Conversation.ID] = peer
		c.mu.Unlock()
	}
	return out, err
}
