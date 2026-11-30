package replyassist

import (
	"errors"

	"connectrpc.com/connect"
)

// Errors of the rules; ConnectError maps them to the wire.
var (
	// ErrChatNotFound: the owner is not (or no longer) in the chat.
	ErrChatNotFound = errors.New("replyassist: chat not found")
	// ErrNotTelegram: the chat is not synced with Telegram by the owner's
	// own bridge account.
	ErrNotTelegram = errors.New("replyassist: chat not synced with Telegram")
	// ErrHidden: the owner hid the chat from AI.
	ErrHidden = errors.New("replyassist: chat hidden from AI")
	// ErrNoCredentials: the machine keeps no work credentials.
	ErrNoCredentials = errors.New("replyassist: machine without work credentials")
	// ErrCapReached: the day's cap is spent.
	ErrCapReached = errors.New("replyassist: daily cap reached")
	// ErrRunNotFound: no open run of this machine and chat.
	ErrRunNotFound = errors.New("replyassist: run not found")
	// ErrContactNotFound: the user is no person of the owner's bridge
	// accounts.
	ErrContactNotFound = errors.New("replyassist: contact not found")
	// ErrTooManyProfiles: the owner keeps MaxProfiles profiles.
	ErrTooManyProfiles = errors.New("replyassist: too many profiles")
	// ErrAnalysisNotFound: no such analysis of the owner.
	ErrAnalysisNotFound = errors.New("replyassist: analysis not found")
	// ErrOpenItemNotFound: no such open item of the owner.
	ErrOpenItemNotFound = errors.New("replyassist: open item not found")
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
	{ErrNotTelegram, connect.CodePermissionDenied, "chat_not_telegram: only chats synced with Telegram by your own account are analysed"},
	{ErrHidden, connect.CodePermissionDenied, "chat_hidden_from_ai: the owner hid this chat from AI; never analyse it"},
	{ErrNoCredentials, connect.CodePermissionDenied, "no_work_credentials: this machine keeps no work credentials; configure them first"},
	{ErrCapReached, connect.CodeResourceExhausted, "reply_cap_reached: the day's analyses are spent"},
	{ErrRunNotFound, connect.CodeNotFound, "run_not_found: no open run of this machine for the chat; begin a new one"},
	{ErrContactNotFound, connect.CodeNotFound, "contact_not_found: not a person of your Telegram or Zalo accounts"},
	{ErrTooManyProfiles, connect.CodeResourceExhausted, "too_many_profiles: remove a profile first"},
	{ErrAnalysisNotFound, connect.CodeNotFound, "analysis_not_found: analysis not found"},
	{ErrOpenItemNotFound, connect.CodeNotFound, "open_item_not_found: open item not found"},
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
