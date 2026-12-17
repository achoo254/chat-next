package bridge

import (
	"context"
	"errors"
	"time"
)

// Seen tells that the account owner read a conversation of the other app up to MaxID, on
// another device: Chat then counts those messages as read too (the feature "read"). Message
// ids of an adapter that sends it are decimal integers that grow with time, as for Read.
type Seen struct {
	Conversation string
	MaxID        string
	// Topic is the topic of a forum read there (Message.Topic); "" for the whole conversation.
	Topic string
}

// ContentsSeen tells that the owner saw some messages on another device, which for a
// message that mentions them reads the mention (as MentionReader keeps it). Conversation
// is "" when the app does not say which one (Telegram, for private chats and basic groups,
// whose message ids are unique per account); IDs are the messages, by Message.ID.
type ContentsSeen struct {
	Conversation string
	IDs          []string
}

// TopicReadWriter is implemented by an adapter whose forums are read one topic at a time:
// when the owner reads a topic in Chat, the other app marks that topic read up to the message.
type TopicReadWriter interface {
	MarkTopicRead(ctx context.Context, acct Account, conv, topic, upToID string) error
}

// ReadWriter is implemented by an adapter that supports "read" going out: when the owner
// reads a chat in Chat, the other app marks it as read up to the message. Marking what is
// already read succeeds without effect.
type ReadWriter interface {
	MarkRead(ctx context.Context, acct Account, conv, upToID string) error
}

// MessageReader is a person who read one of the owner's messages in a group, and when.
type MessageReader struct {
	Participant Participant
	At          time.Time
}

// ReadersReader is implemented by an adapter that can say who in a group read one of the
// owner's messages. The app may refuse (Telegram tells only for small groups and recent
// messages): MessageReaders then returns ErrReadersHidden. People who hide when they read
// are left out of the list.
type ReadersReader interface {
	MessageReaders(ctx context.Context, acct Account, conv, msgID string) ([]MessageReader, error)
}

// ErrReadersHidden is returned by ReadersReader when the app does not tell who read that
// message (a group too big, a message too old, or not a group).
var ErrReadersHidden = errors.New("bridge: the other app does not tell who read this message")
