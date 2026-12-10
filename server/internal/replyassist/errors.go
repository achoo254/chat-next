package replyassist

import (
	"errors"

	"connectrpc.com/connect"
)

// Errors of the rules; ConnectError maps them to the wire.
var (
	// ErrChatNotFound: the owner is not (or no longer) in the chat.
	ErrChatNotFound = errors.New("replyassist: chat not found")
	// ErrHidden: the owner hid the chat from AI.
	ErrHidden = errors.New("replyassist: chat hidden from AI")
	// ErrContactNotFound: the user is no person of the owner's bridge
	// accounts.
	ErrContactNotFound = errors.New("replyassist: contact not found")
	// ErrTooManyProfiles: the owner keeps MaxProfiles profiles.
	ErrTooManyProfiles = errors.New("replyassist: too many profiles")
	// ErrProfileChanged: the profile is not the one the change was made
	// from.
	ErrProfileChanged = errors.New("replyassist: profile changed")
)

// invalidError is a request field out of its bounds.
type invalidError struct{ msg string }

func (e *invalidError) Error() string { return e.msg }

func invalid(msg string) error { return &invalidError{msg: msg} }

var wire = []struct {
	err  error
	code connect.Code
	msg  string
}{
	{ErrChatNotFound, connect.CodeNotFound, "chat not found"},
	{ErrHidden, connect.CodePermissionDenied, "chat_hidden_from_ai: the owner hid this chat from AI; never read it"},
	{ErrContactNotFound, connect.CodeNotFound, "contact_not_found: not a person of your Telegram or Zalo accounts"},
	{ErrTooManyProfiles, connect.CodeResourceExhausted, "too_many_profiles: remove a profile first"},
	{ErrProfileChanged, connect.CodeAborted, "profile_changed: the profile changed since it was read; read it again"},
}

// ConnectError maps an error of this package to its Connect error; ok is
// false for any other error (an internal one).
func ConnectError(err error) (error, bool) {
	var inv *invalidError
	if errors.As(err, &inv) {
		return connect.NewError(connect.CodeInvalidArgument, errors.New(inv.msg)), true
	}
	for _, w := range wire {
		if errors.Is(err, w.err) {
			return connect.NewError(w.code, errors.New(w.msg)), true
		}
	}
	return nil, false
}
