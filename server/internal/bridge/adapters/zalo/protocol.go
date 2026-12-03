package zalo

import (
	"bytes"
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
)

// protocolVersion is the stdio protocol of the sidecar this adapter speaks
// (src/entry.mjs of the sidecar). A bundle that announces another version is
// refused instead of half understood: the bundle ships in the same commit as
// this code and its hash is checked at startup, so only a broken deploy can
// pair them wrong. Version 3 lets a QR login skip the listener and names the
// reason of a failed login; version 4 sends a text to one person and reads
// the newest page of 1-1 messages (send, history); version 5 gives a history
// message the hash of its text instead of the text; version 6 gives a 1-1
// message the photo URL of the other person; version 7 the phone number their
// profile showed (dropped in 12); version 8 sends a photo or a file to one person (file_chunk,
// send_media); version 9 sets or takes back the owner's reaction to a message
// (react) and gives a history message its client id; version 11 gives a 1-1
// message when the other person was last online (peerSeen); version 10 recalls a
// message the owner sent (undo); version 12 no longer carries the phone number of the other person (peerPhone);
// version 13 delivers group messages with the group's id, name and photo, lets send, send_media, react,
// undo and history name a group (group), and reads the name and photo of groups (group_info); version 14
// gives a group message its mentions and a poll message its poll, lets send carry mentions, reads, votes in,
// closes and creates polls (poll_read, poll_vote, poll_lock, poll_create), tells a poll that changed (poll),
// and names the poll of a poll message of a history page; version 15 gives the account event the id of the
// account's own storage conversation (cloudId); version 16 reads the account's own display name (own_profile).
const protocolVersion = 16

// maxLineBytes bounds one line of the sidecar's stdout. A QR image is about
// 10 KiB and a text message far less; a longer line is a broken sidecar.
const maxLineBytes = 1 << 20

// Commands the sidecar reads on stdin.
const (
	cmdLoginQR      = "login_qr"
	cmdLoginSession = "login_session"
	cmdSend         = "send"
	cmdHistory      = "history"
	// cmdFileChunk carries a piece of the file of the send_media command with the
	// same id; it has no answer.
	cmdFileChunk  = "file_chunk"
	cmdSendMedia  = "send_media"
	cmdReact      = "react"
	cmdUndo       = "undo"
	cmdGroupInfo  = "group_info"
	cmdOwnProfile = "own_profile"
	cmdPollRead   = "poll_read"
	cmdPollVote   = "poll_vote"
	cmdPollLock   = "poll_lock"
	cmdPollCreate = "poll_create"
)

// Events the sidecar writes on stdout.
const (
	evReady      = "ready"
	evQR         = "qr"
	evQRScanned  = "qr_scanned"
	evQRExpired  = "qr_expired"
	evQRDeclined = "qr_declined"
	evLoggedIn   = "logged_in"
	evAccount    = "account"
	evMessage    = "message"
	evOther      = "event"
	evListener   = "listener"
	evError      = "error"
	// Answers to a command with an id (send, history). They are routed to
	// the caller by id and never reach the listener's loop.
	evSent            = "sent"
	evReacted         = "reacted"
	evUndone          = "undone"
	evSendError       = "send_error"
	evHistory         = "history"
	evHistoryError    = "history_error"
	evGroupInfo       = "group_info"
	evGroupInfoError  = "group_info_error"
	evOwnProfile      = "own_profile"
	evOwnProfileError = "own_profile_error"
	evPollRead        = "poll_read"
	evPollDone        = "poll_done"
	evPollError       = "poll_error"
	// evPoll tells a poll of a group that changed; it is not an answer.
	evPoll = "poll"
)

// isAnswer reports whether an event answers a command with an id.
func isAnswer(ev string) bool {
	return ev == evSent || ev == evReacted || ev == evUndone || ev == evSendError || ev == evHistory || ev == evHistoryError ||
		ev == evGroupInfo || ev == evGroupInfoError || ev == evOwnProfile || ev == evOwnProfileError || ev == evPollRead || ev == evPollDone || ev == evPollError
}

// command is one line written to the sidecar.
type command struct {
	Cmd     string          `json:"cmd"`
	Session json.RawMessage `json:"session,omitempty"`
	// Listen false asks login_qr to stop at the account event (protocol 3).
	Listen *bool `json:"listen,omitempty"`
	// ID names a send or history command; its answer carries it back.
	ID   string `json:"id,omitempty"`
	To   string `json:"to,omitempty"`   // send: the person's Zalo id
	Text string `json:"text,omitempty"` // send: never logged; send_media: the caption of a photo
	Peer string `json:"peer,omitempty"` // history: the person's Zalo id
	// file_chunk: base64 of the next bytes of the file. Never logged.
	Data string `json:"data,omitempty"`
	// send_media: "photo" or "file", the file name (never logged), its size in
	// bytes and, for a photo, its pixel size.
	Kind string `json:"kind,omitempty"`
	Name string `json:"name,omitempty"`
	Size int64  `json:"size,omitempty"`
	// react: the message (its id and the client id Zalo gave it, "0" when
	// unknown) and the Zalo reaction code, "" taking the reaction back.
	MsgID    string  `json:"msgId,omitempty"`
	CliMsgID string  `json:"cliMsgId,omitempty"`
	Icon     *string `json:"icon,omitempty"`
	Width    int     `json:"width,omitempty"`
	Height   int     `json:"height,omitempty"`
	// Group says To (history: Peer) is the id of a group, not of a person.
	Group bool `json:"group,omitempty"`
	// group_info: the ids of the groups to read.
	Groups []string `json:"groups,omitempty"`
	// send to a group: the people the text mentions.
	Mentions []mentionWire `json:"mentions,omitempty"`
	// poll_read: the poll ids to read; poll_vote and poll_lock: the poll.
	Polls []string `json:"polls,omitempty"`
	Poll  string   `json:"poll,omitempty"`
	// poll_vote: the owner's answers by index ([]int, empty takes the vote back);
	// poll_create: the answers' texts ([]string).
	Options any `json:"options,omitempty"`
	// poll_create: the question and how the poll is answered.
	Question  string `json:"question,omitempty"`
	Multiple  bool   `json:"multiple,omitempty"`
	Anonymous bool   `json:"anonymous,omitempty"`
}

// mentionWire is a mention of a group message: the person (Zalo id, "-1" for everyone)
// and where the name is in the text, in UTF-16 code units.
type mentionWire struct {
	UID looseString `json:"uid"`
	Pos int         `json:"pos"`
	Len int         `json:"len"`
}

// pollWire is a poll as the sidecar reads it (src/poll.mjs pollView).
type pollWire struct {
	ID        looseString      `json:"id"`
	Question  string           `json:"question"`
	Options   []pollOptionWire `json:"options"`
	Multiple  bool             `json:"multiple"`
	Anonymous bool             `json:"anonymous"`
	Closed    bool             `json:"closed"`
	Creator   looseString      `json:"creator"`
	Voters    int              `json:"voters"`
}

// pollOptionWire is one answer of a poll: its votes, the Zalo ids of who chose it (empty
// for an anonymous poll) and whether the owner did.
type pollOptionWire struct {
	Text      string        `json:"text"`
	Votes     int           `json:"votes"`
	Voted     bool          `json:"voted"`
	VoterUIDs []looseString `json:"voters"`
}

// errCodeSessionRejected is the error code of a login Zalo refused (sidecar
// src/login-failure.mjs); the other codes only say the login failed.
const errCodeSessionRejected = "session_rejected"

// wireEvent is one line read from the sidecar. Every event shares this shape;
// a field an event does not carry stays at its zero value. Payloads the
// adapter does not read stay raw and are never logged.
type wireEvent struct {
	Ev       string          `json:"ev"`
	Protocol int             `json:"protocol"`
	Image    string          `json:"image"`
	Session  json.RawMessage `json:"session"`
	UID      looseString     `json:"uid"`
	// CloudID is the account's own storage conversation (account event), "" when unknown.
	CloudID looseString `json:"cloudId"`
	// message
	Thread   string          `json:"thread"`
	Self     bool            `json:"self"`
	MsgType  looseString     `json:"msgType"`
	Content  json.RawMessage `json:"content"`
	MsgID    looseString     `json:"msgId"`
	CliMsgID looseString     `json:"cliMsgId"`
	UIDFrom  looseString     `json:"uidFrom"`
	IDTo     looseString     `json:"idTo"`
	DName    string          `json:"dName"`
	// PeerName is the other person's name looked up by the sidecar for a message
	// the owner sent (there dName is the owner's own name).
	PeerName string `json:"peerName"`
	// PeerAvatar is the https URL of the other person's photo, "" when unknown.
	PeerAvatar string `json:"peerAvatar"`
	// PeerSeen is when the other person was last online, milliseconds since 1970;
	// 0 when unknown or hidden.
	PeerSeen int64       `json:"peerSeen"`
	TS       looseString `json:"ts"`
	// GroupID, GroupName and GroupAvatar describe the group of a group message;
	// the name and the photo URL are "" when the sidecar could not look them up.
	GroupID     looseString `json:"groupId"`
	GroupName   string      `json:"groupName"`
	GroupAvatar string      `json:"groupAvatar"`
	// Mentions of a group message; PollID and Poll of a poll message (Poll nil when the
	// sidecar could not read it), and of a poll event.
	Mentions []mentionWire `json:"mentions"`
	PollID   looseString   `json:"pollId"`
	Poll     *pollWire     `json:"poll"`
	// event, listener, error
	Name    string          `json:"name"`
	Payload json.RawMessage `json:"payload"`
	State   string          `json:"state"`
	Code    looseString     `json:"code"`
	Message string          `json:"message"`
	// answers: sent, send_error (send and send_media), history, history_error
	ID       string      `json:"id"`
	ZaloCode looseString `json:"zaloCode"`
	// Reason says why a history page was not read (history_error "failed"), in the
	// sidecar's own words: "zalo <code>", "http <status>", "network", "shape", "bad_peer"
	// or "other".
	Reason   string           `json:"reason"`
	Count    int              `json:"count"`
	OldestTS looseString      `json:"oldestTs"`
	Messages []historyMessage `json:"messages"`
	// group_info: the name and photo of each group Zalo told about, by id.
	Groups map[string]groupWire `json:"groups"`
	// own_profile: the account's own display name, "" when Zalo shows none.
	DisplayName string `json:"displayName"`
	// poll_read: each poll read, by poll id.
	Polls map[string]pollWire `json:"polls"`
}

// groupWire is what group_info says about one group.
type groupWire struct {
	Name   string `json:"name"`
	About  string `json:"about"`
	Avatar string `json:"avatar"`
}

// historyMessage is one message of a history page (sidecar src/history.mjs).
// TextHash is the hash of the text of a text message (see hashText), empty
// otherwise: matching needs equality only, and a page of hashes keeps the line
// short whatever the texts are.
type historyMessage struct {
	Self     bool        `json:"self"`
	MsgType  looseString `json:"msgType"`
	TextHash string      `json:"textHash"`
	MsgID    looseString `json:"msgId"`
	CliMsgID looseString `json:"cliMsgId"`
	TS       looseString `json:"ts"`
	// PollID names the poll of a poll message.
	PollID looseString `json:"pollId"`
}

// decodeEvent parses one stdout line. A line that is not a JSON object with an
// "ev" name is an error; the caller drops it without logging its content.
func decodeEvent(line []byte) (wireEvent, error) {
	var ev wireEvent
	if err := json.Unmarshal(line, &ev); err != nil {
		return wireEvent{}, errors.New("zalo: sidecar line is not an event")
	}
	if ev.Ev == "" {
		return wireEvent{}, errors.New("zalo: sidecar event without a name")
	}
	return ev, nil
}

// looseString takes a JSON string, number or null: Zalo sends ids and times
// either way depending on the path that produced them.
type looseString string

// UnmarshalJSON implements json.Unmarshaler.
func (s *looseString) UnmarshalJSON(data []byte) error {
	data = bytes.TrimSpace(data)
	switch {
	case bytes.Equal(data, []byte("null")):
		*s = ""
	case len(data) > 0 && data[0] == '"':
		var v string
		if err := json.Unmarshal(data, &v); err != nil {
			return err
		}
		*s = looseString(v)
	default:
		var n json.Number
		if err := json.Unmarshal(data, &n); err != nil {
			return errors.New("zalo: expected a string or a number")
		}
		*s = looseString(n.String())
	}
	return nil
}

// zaloID matches the ids of messages and of the people in them (decimal
// digits on the account observed; any short plain token is taken so an
// unexpected form drops nothing).
var zaloID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// accountUID matches the id of the signed-in account, which keys the external
// account: decimal digits only, so "undefined" or "null" never pass.
var accountUID = regexp.MustCompile(`^[0-9]{1,20}$`)

// codeWord is what a code from the sidecar may look like to be printed.
var codeWord = regexp.MustCompile(`^[A-Za-z0-9_]{1,40}$`)

// safeCode keeps a code from the sidecar printable in a log or an error: a
// short word of letters, digits and underscores, or "other".
func safeCode(s string) string {
	if codeWord.MatchString(s) {
		return s
	}
	return "other"
}

// listenerCode is the websocket close code of a listener event, 0 when absent.
func listenerCode(s looseString) int {
	n, err := strconv.Atoi(string(s))
	if err != nil {
		return 0
	}
	return n
}
