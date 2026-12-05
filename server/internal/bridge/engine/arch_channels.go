package engine

import (
	"context"
	"errors"
	"fmt"

	"app.local/server/internal/bridge"
	"app.local/server/internal/chat"
	"github.com/jackc/pgx/v5"
)

// The public channels of the Architecture menu (ADR 0042), on the owner's own
// account of an app that has them (Telegram): looking for channels and reading
// a sample for the reader machine, and joining and leaving the channels the
// Advisor approved and dropped. Nothing here sends a message.

var (
	// ErrNoPublicChannelsAccount is returned when the owner has no signed-in
	// account of an app with public channels.
	ErrNoPublicChannelsAccount = errors.New("bridge: no signed-in account of an app with public channels")
	// ErrSyncOff is returned for a join when the account does not sync its
	// conversations: the channel would never reach Chat.
	ErrSyncOff = errors.New("bridge: the account does not sync its conversations")
)

// ArchivedChannel is a channel the owner's account is in after JoinArchived.
type ArchivedChannel struct {
	// ChatID is the chat in Chat that copies it.
	ChatID int64
	// ByFeature: the account joined it now; false when the owner was in it already.
	ByFeature bool
}

// publicChannelsAccount is the owner's first signed-in account whose app
// implements has (an adapter's interface), with its opened session.
func publicChannelsAccount[T any](ctx context.Context, e *Engine, owner int64) (*accountRow, bridge.Account, T, error) {
	var zero T
	rows, err := e.db.pool.Query(ctx, `SELECT id, source FROM external_accounts WHERE owner_id = $1 AND status = 'active' ORDER BY id`, owner)
	if err != nil {
		return nil, bridge.Account{}, zero, fmt.Errorf("bridge: accounts: %w", err)
	}
	type candidate struct {
		id     int64
		source string
	}
	var list []candidate
	for rows.Next() {
		var c candidate
		if err := rows.Scan(&c.id, &c.source); err != nil {
			rows.Close()
			return nil, bridge.Account{}, zero, fmt.Errorf("bridge: accounts: %w", err)
		}
		list = append(list, c)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, bridge.Account{}, zero, fmt.Errorf("bridge: accounts: %w", err)
	}
	for _, c := range list {
		impl, ok := e.adapters[c.source].(T)
		if !ok {
			continue
		}
		a, err := e.db.loadAccount(ctx, c.id)
		if err != nil {
			return nil, bridge.Account{}, zero, err
		}
		session, err := e.box.Open(a.Secret, bridge.SecretAAD(a.ID, a.OwnerID, a.Source))
		if err != nil {
			// A session that does not open is an account that must sign in again.
			continue
		}
		return a, bridge.Account{ID: fmt.Sprint(a.ID), Session: session, State: a.UpdateState}, impl, nil
	}
	return nil, bridge.Account{}, zero, ErrNoPublicChannelsAccount
}

// SearchPublicChannels finds public channels and groups by words, on the
// owner's account.
func (e *Engine) SearchPublicChannels(ctx context.Context, owner int64, query string) ([]bridge.PublicChannel, error) {
	_, acct, r, err := publicChannelsAccount[bridge.PublicChannelReader](ctx, e, owner)
	if err != nil {
		return nil, err
	}
	return r.SearchPublicChannels(ctx, acct, query)
}

// SimilarChannels lists the public channels the app recommends next to username.
func (e *Engine) SimilarChannels(ctx context.Context, owner int64, username string) ([]bridge.PublicChannel, error) {
	_, acct, r, err := publicChannelsAccount[bridge.PublicChannelReader](ctx, e, owner)
	if err != nil {
		return nil, err
	}
	return r.SimilarChannels(ctx, acct, username)
}

// SampleChannel reads the newest posts of a public channel without joining it.
func (e *Engine) SampleChannel(ctx context.Context, owner int64, username string, limit int) ([]bridge.ChannelPost, error) {
	_, acct, r, err := publicChannelsAccount[bridge.PublicChannelReader](ctx, e, owner)
	if err != nil {
		return nil, err
	}
	return r.SampleChannel(ctx, acct, username, limit)
}

// JoinArchived joins the public channel username on the owner's account,
// archived and muted (unless the owner is in it already), and gives it its
// chat in Chat at once, imported like any synced conversation. The chat is
// made here rather than waited for from the next listing, so the caller gets
// its id in the same call.
func (e *Engine) JoinArchived(ctx context.Context, owner int64, username string) (ArchivedChannel, error) {
	a, acct, j, err := publicChannelsAccount[bridge.ArchivedJoiner](ctx, e, owner)
	if err != nil {
		return ArchivedChannel{}, err
	}
	if a.SyncState != SyncSyncing && a.SyncState != SyncLive {
		return ArchivedChannel{}, ErrSyncOff
	}
	joined, err := j.JoinArchived(ctx, acct, username)
	if joined.Conversation.ID == "" {
		if err == nil {
			err = errors.New("bridge: the app joined no conversation")
		}
		return ArchivedChannel{}, err
	}
	if err != nil {
		// Joined but not archived or muted: the channel is read all the same.
		e.logger.Warn("a channel was joined but not put out of the way", "account", a.ID, "conversation", joined.Conversation.ID, "reason", err.Error())
	}
	out := ArchivedChannel{ByFeature: joined.ByFeature}
	out.ChatID, err = e.linkConversation(ctx, a.ID, joined.Conversation, DefaultWindow, chat.DirectionBoth)
	if err != nil {
		// The runner may have linked it in the meantime (both insert the same row).
		l, lerr := e.db.link(ctx, a.ID, joined.Conversation.ID)
		if lerr != nil || l == nil {
			return out, fmt.Errorf("bridge: give the joined channel its chat: %w", err)
		}
		out.ChatID = l.ChatID
	}
	e.Nudge(a.ID, joined.Conversation.ID)
	return out, nil
}

// LeaveArchived leaves the channel copied by chat chatID on the owner's
// account that copies it. A chat that copies no channel or group of the
// owner's accounts is ErrNotFound; the account being out of it already is no
// failure.
func (e *Engine) LeaveArchived(ctx context.Context, owner, chatID int64) error {
	var accountID int64
	var conv string
	err := e.db.pool.QueryRow(ctx, `SELECT x.account_id, x.external_chat_id FROM external_chats x
		JOIN external_accounts a ON a.id = x.account_id JOIN chats c ON c.id = x.chat_id
		WHERE a.owner_id = $1 AND x.chat_id = $2 AND c.type IN ('channel', 'group')`, owner, chatID).Scan(&accountID, &conv)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return fmt.Errorf("bridge: channel to leave: %w", err)
	}
	a, err := e.ownedAccount(ctx, owner, accountID)
	if err != nil {
		return err
	}
	leaver, ok := e.adapters[a.Source].(bridge.GroupLifecycle)
	if !ok {
		return ErrFeatureUnsupported
	}
	if a.Status != "active" {
		return ErrNoPublicChannelsAccount
	}
	session, err := e.box.Open(a.Secret, bridge.SecretAAD(a.ID, a.OwnerID, a.Source))
	if err != nil {
		return ErrNoPublicChannelsAccount
	}
	return leaver.LeaveGroup(ctx, bridge.Account{ID: fmt.Sprint(a.ID), Session: session, State: a.UpdateState}, conv)
}
