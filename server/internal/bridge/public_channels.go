package bridge

import (
	"context"
	"errors"
	"time"
)

// The public channels of the other app, for the Architecture menu (ADR 0042):
// the owner's reader machine looks for public channels and groups, reads a
// sample of one without joining it, and the server joins the ones approved,
// out of the owner's way. Nothing here ever sends a message. An app without
// public channels (Zalo) implements neither interface, and the engine
// answers ErrFeatureUnsupported.

// ErrNoSuchChannel is returned for a name that is no public channel or public
// group of the other app: nobody has it, or it is a person, a bot, or a
// private group or channel.
var ErrNoSuchChannel = errors.New("bridge: no public channel or group by that name")

// PublicChannel is a public channel or public group found in the other app.
type PublicChannel struct {
	// Username is its public name, without @.
	Username string
	Title    string
	// Participants is how many members it has, 0 when the app does not say.
	Participants int
}

// ChannelPost is the text of one post of a public channel or group.
type ChannelPost struct {
	Date time.Time
	Text string
}

// PublicChannelReader is implemented by an adapter that can look for public
// channels and read them without joining.
type PublicChannelReader interface {
	// SearchPublicChannels finds public channels and groups by words of their
	// name or description, at most 20.
	SearchPublicChannels(ctx context.Context, acct Account, query string) ([]PublicChannel, error)
	// SimilarChannels lists the public channels the app recommends next to
	// the channel username, at most 20.
	SimilarChannels(ctx context.Context, acct Account, username string) ([]PublicChannel, error)
	// SampleChannel reads the text of the newest posts of a public channel or
	// group, newest first, at most limit (1 to 30), without joining it. A post
	// with no text is left out.
	SampleChannel(ctx context.Context, acct Account, username string, limit int) ([]ChannelPost, error)
}

// ArchivedJoin is a public channel the account is in after JoinArchived.
type ArchivedJoin struct {
	// Conversation is the channel as ListConversations would list it.
	Conversation Conversation
	// ByFeature: the account joined it now. False when it was in it already,
	// and then nothing about it was changed.
	ByFeature bool
}

// ArchivedJoiner is implemented by an adapter that can join a public channel
// or group out of the owner's way: archived and muted for good. Leaving one is
// GroupLifecycle.LeaveGroup.
type ArchivedJoiner interface {
	// JoinArchived joins the public channel or group username, then archives
	// and mutes it, unless the account is in it already. A join that went
	// through is returned even when archiving or muting it then failed (the
	// error says so); with no Conversation.ID nothing was joined.
	JoinArchived(ctx context.Context, acct Account, username string) (ArchivedJoin, error)
}
