package zalo

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"

	"app.local/server/internal/bridge"
)

// Polls of Zalo groups (Zalo has no polls in 1-1 chats). A poll is posted into the group as a
// message of type "group.poll"; the poll itself has a poll id of its own, which reading, voting
// and closing need. The adapter gives it as Poll.Ref, Chat keeps it with the poll and hands it
// back in bridge.PollKey. Answers are named by their index in the order they were made (the
// sidecar sorts Zalo's option ids).

// msgTypePoll is the type of a poll message.
const msgTypePoll = "group.poll"

// Actions of a poll message (content.action, seen on a real account 29/11/2026): "create"
// posts the poll; "vote" tells that someone voted in it, and is no message of its own.
const pollActionCreate = "create"

// pollAction is the action a poll message's content names, "" when it names none.
func pollAction(content json.RawMessage) string {
	var c struct {
		Action string `json:"action"`
	}
	if json.Unmarshal(content, &c) != nil {
		return ""
	}
	return c.Action
}

// isPollNotice reports whether a message only tells about a poll (a vote) rather than posting
// one: Chat takes it as the poll's new results, not as a message. A poll message naming no
// action is taken as the poll itself.
func isPollNotice(ev wireEvent) bool {
	if string(ev.MsgType) != msgTypePoll {
		return false
	}
	a := pollAction(ev.Content)
	return a != "" && a != pollActionCreate
}

// labelPoll stands in for a poll whose detail could not be read when it arrived.
const labelPoll = "[Bình chọn]"

// Bounds of a poll Chat makes in Zalo: Chat's own (2 to 10 answers).
const (
	pollOptionsMin = 2
	pollOptionsMax = 10
	// pollsPerRead is how many polls one poll_read asks about (the sidecar's MAX_POLLS_PER_READ).
	pollsPerRead = 20
	// pollReadAnswer bounds the wait for a poll_read answer (one request per poll).
	pollReadAnswer = 30 * time.Second
	// maxKnownPolls bounds the polls whose message the adapter remembers, per account.
	maxKnownPolls = 2048
)

// pollIDPattern is what a poll id looks like: digits that fit a JavaScript number.
var pollIDPattern = regexp.MustCompile(`^[0-9]{1,15}$`)

var (
	_ bridge.PollReader = (*Adapter)(nil)
	_ bridge.PollWriter = (*Adapter)(nil)
)

// errPollRefused is a vote or closing Zalo would not take.
var errPollRefused = errors.New("zalo: the poll does not take this (closed, or not the owner's)")

// mapPoll turns a poll the sidecar read into the bridge's, results included. ownerUID is the
// signed-in account: its votes are the owner's (Chosen), not a member's.
func mapPoll(p pollWire, ownerUID string) (*bridge.Poll, bool) {
	id := string(p.ID)
	if !pollIDPattern.MatchString(id) || strings.TrimSpace(p.Question) == "" || len(p.Options) == 0 {
		return nil, false
	}
	out := &bridge.Poll{Question: p.Question, Multiple: p.Multiple, Public: !p.Anonymous, Ref: id}
	for _, o := range p.Options {
		out.Options = append(out.Options, o.Text)
	}
	out.Results = pollResults(p, ownerUID)
	return out, true
}

// pollResults is the state of a poll: the votes of each answer, how many voted, the owner's
// answers, whether it is closed and, when it is not anonymous, who chose what.
func pollResults(p pollWire, ownerUID string) bridge.PollResults {
	r := bridge.PollResults{Closed: p.Closed, OwnerKnown: true, Counts: make([]int, len(p.Options)), Voters: max(p.Voters, 0)}
	byUID := map[string]*bridge.PollVote{}
	var order []string
	complete := true
	for i, o := range p.Options {
		r.Counts[i] = max(o.Votes, 0)
		// The owner's answer: Zalo's own flag, or the owner among the voters it names.
		if o.Voted || (ownerUID != "" && slices.Contains(o.VoterUIDs, looseString(ownerUID))) {
			r.Chosen = append(r.Chosen, i)
		}
		if len(o.VoterUIDs) < o.Votes {
			complete = false
		}
		for _, raw := range o.VoterUIDs {
			uid := string(raw)
			if !accountUID.MatchString(uid) || uid == ownerUID {
				continue // the owner's answers are Chosen
			}
			v := byUID[uid]
			if v == nil {
				v = &bridge.PollVote{From: bridge.Participant{ID: uid, Name: "Zalo " + uid, NameUnknown: true}}
				byUID[uid] = v
				order = append(order, uid)
			}
			v.Options = append(v.Options, i)
		}
	}
	if !p.Anonymous {
		r.VotesKnown, r.VotesComplete = true, complete
		for _, uid := range order {
			r.Votes = append(r.Votes, *byUID[uid])
		}
	}
	return r
}

// withPoll makes a poll message carry its poll, or the label when the sidecar could not read it.
func withPoll(m *bridge.Message, ev wireEvent, ownerUID string) {
	if string(ev.MsgType) != msgTypePoll {
		return
	}
	m.Text, m.Media, m.Entities = labelPoll, nil, nil
	if ev.Poll == nil {
		return
	}
	if p, ok := mapPoll(*ev.Poll, ownerUID); ok {
		m.Text, m.Poll = "", p
	}
}

// rememberPoll keeps which message posted a poll, and wakes a send waiting for it.
func (h *heardAccount) rememberPoll(pollID, msgID string) {
	if !pollIDPattern.MatchString(pollID) || msgID == "" {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.polls == nil {
		h.polls = newBoundedIDMap(maxKnownPolls)
	}
	h.polls.put(pollID, msgID)
	if ch := h.pollWaits[pollID]; ch != nil {
		delete(h.pollWaits, pollID)
		ch <- msgID
	}
}

// pollMessage is the message that posted a poll, "" when it was not heard here.
func (h *heardAccount) pollMessage(pollID string) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.polls == nil {
		return ""
	}
	return h.polls.vals[pollID]
}

// awaitPollMessage waits up to wait for the message of a poll to be heard.
func (h *heardAccount) awaitPollMessage(ctx context.Context, pollID string, wait time.Duration) string {
	h.mu.Lock()
	if h.polls != nil && h.polls.vals[pollID] != "" {
		id := h.polls.vals[pollID]
		h.mu.Unlock()
		return id
	}
	if h.pollWaits == nil {
		h.pollWaits = map[string]chan string{}
	}
	ch := make(chan string, 1)
	h.pollWaits[pollID] = ch
	h.mu.Unlock()
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case id := <-ch:
		return id
	case <-ctx.Done():
	case <-timer.C:
	}
	h.mu.Lock()
	if h.pollWaits[pollID] == ch {
		delete(h.pollWaits, pollID)
	}
	h.mu.Unlock()
	select {
	case id := <-ch: // heard while giving up
		return id
	default:
		return ""
	}
}

// deliverPoll hands the engine a poll that changed, when its message was heard here (else
// the engine's timer reads it).
func (a *Adapter) deliverPoll(ctx context.Context, heard *heardAccount, ownerUID string, ev wireEvent, out chan<- bridge.Event) error {
	gid, pollID := string(ev.GroupID), string(ev.PollID)
	if ev.Poll == nil || !accountUID.MatchString(gid) || !pollIDPattern.MatchString(pollID) {
		return nil
	}
	msgID := heard.pollMessage(pollID)
	if msgID == "" {
		return nil
	}
	pr := pollResults(*ev.Poll, ownerUID)
	pr.Conversation, pr.ID = groupConv(gid), msgID
	select {
	case <-ctx.Done():
		return ctx.Err()
	case out <- bridge.Event{Poll: &pr}:
		return nil
	}
}

// ownerOf is the Zalo id of the account a sidecar listens for, "" when none listens.
func (a *Adapter) ownerOf(account string) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	if s := a.subs[account]; s != nil {
		return s.uid
	}
	return ""
}

// PollResults implements bridge.PollReader: the polls of a group are read by their poll id
// through the account's listening sidecar. Without a running sidecar, or when a read fails,
// the polls not read are left out and the engine asks again on its next look.
func (a *Adapter) PollResults(ctx context.Context, acct bridge.Account, conv string, polls []bridge.PollKey) ([]bridge.PollResults, error) {
	if _, group, ok := target(conv); !ok || !group {
		return nil, nil
	}
	byPoll := map[string]string{}
	var ids []string
	for _, k := range polls {
		if pollIDPattern.MatchString(k.Ref) && byPoll[k.Ref] == "" {
			byPoll[k.Ref] = k.ID
			ids = append(ids, k.Ref)
		}
	}
	side := a.sidecarOf(acct.ID)
	if side == nil || len(ids) == 0 {
		return nil, nil
	}
	owner := a.ownerOf(acct.ID)
	var out []bridge.PollResults
	for start := 0; start < len(ids); start += pollsPerRead {
		batch := ids[start:min(start+pollsPerRead, len(ids))]
		ev, err := side.request(ctx, command{Cmd: cmdPollRead, ID: a.nextRequestID(), Polls: batch}, pollReadAnswer)
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if err != nil || ev.Ev != evPollRead {
			a.logger.Warn("zalo polls not read", "event", safeCode(ev.Ev))
			return out, nil
		}
		for _, id := range batch {
			p, ok := ev.Polls[id]
			if !ok || string(p.ID) != id {
				continue
			}
			pr := pollResults(p, owner)
			pr.Conversation, pr.ID = conv, byPoll[id]
			out = append(out, pr)
		}
	}
	return out, nil
}

// pollTarget checks that a vote or closing names a poll of a Zalo group.
func pollTarget(conv string, poll bridge.PollKey) error {
	if _, group, ok := target(conv); !ok || !group {
		return fmt.Errorf("%w: Zalo has polls only in groups", bridge.ErrNotAllowed)
	}
	if !pollIDPattern.MatchString(poll.Ref) {
		return fmt.Errorf("%w: the poll id of this Zalo poll is not known", bridge.ErrNotAllowed)
	}
	return nil
}

// pollCall runs one poll command (a vote, a closing) in the account's sending turn, at least
// sendGap after its last send, and reads its answer.
func (a *Adapter) pollCall(ctx context.Context, acct bridge.Account, c command) (wireEvent, error) {
	st := a.sendStateFor(acct.ID)
	select {
	case st.turn <- struct{}{}:
	case <-ctx.Done():
		return wireEvent{}, ctx.Err()
	}
	defer func() { <-st.turn }()
	side := a.sidecarOf(acct.ID)
	if side == nil {
		return wireEvent{}, errNotListening
	}
	if err := a.waitGap(ctx, st); err != nil {
		return wireEvent{}, err
	}
	st.lastSend = a.now()
	c.ID = a.nextRequestID()
	ev, err := side.request(ctx, c, a.timing.sendAnswer)
	if err != nil {
		return wireEvent{}, fmt.Errorf("zalo: whether the poll took it is not known: %w", err)
	}
	if ev.Ev == evPollDone {
		return ev, nil
	}
	code := safeCode(string(ev.Code))
	if ev.Ev != evSendError {
		code = "unclear"
	}
	_, err = sendError(code, safeCode(string(ev.ZaloCode)))
	a.logger.Warn("zalo poll action failed", "command", c.Cmd, "code", code, "zalo_code", safeCode(string(ev.ZaloCode)))
	return ev, err
}

// VotePoll implements bridge.PollWriter: the owner's answers, by index; none takes the vote back.
func (a *Adapter) VotePoll(ctx context.Context, acct bridge.Account, conv string, poll bridge.PollKey, options []int) error {
	if err := pollTarget(conv, poll); err != nil {
		return err
	}
	if len(options) > pollOptionsMax {
		return fmt.Errorf("%w: too many answers", bridge.ErrNotAllowed)
	}
	chosen := make([]int, 0, len(options))
	for _, o := range options {
		if o < 0 || o >= pollOptionsMax {
			return fmt.Errorf("%w: no answer %d", bridge.ErrNotAllowed, o)
		}
		chosen = append(chosen, o)
	}
	_, err := a.pollCall(ctx, acct, command{Cmd: cmdPollVote, Poll: poll.Ref, Options: chosen})
	return err
}

// ClosePoll implements bridge.PollWriter: Zalo locks the poll. A poll already closed is
// closed: a refusal is checked against the poll before it is returned.
func (a *Adapter) ClosePoll(ctx context.Context, acct bridge.Account, conv string, poll bridge.PollKey) error {
	if err := pollTarget(conv, poll); err != nil {
		return err
	}
	_, err := a.pollCall(ctx, acct, command{Cmd: cmdPollLock, Poll: poll.Ref})
	if err == nil || !errors.Is(err, bridge.ErrNotAllowed) {
		return err
	}
	read, rerr := a.PollResults(ctx, acct, conv, []bridge.PollKey{poll})
	if rerr == nil && len(read) == 1 && read[0].Closed {
		return nil
	}
	return err
}

// checkPoll refuses a poll Zalo cannot take: outside a group, a quiz, or the wrong number of answers.
func checkPoll(m bridge.OutMessage) error {
	p := m.Poll
	if _, group, ok := target(m.Conversation); !ok || !group {
		return fmt.Errorf("%w: Zalo has polls only in groups", bridge.ErrNotAllowed)
	}
	switch {
	case m.Topic != "":
		return fmt.Errorf("%w: Zalo chats have no topics", bridge.ErrNotAllowed)
	case p.Quiz:
		return fmt.Errorf("%w: Zalo polls have no quiz", bridge.ErrNotAllowed)
	case strings.TrimSpace(p.Question) == "" || len(p.Options) < pollOptionsMin || len(p.Options) > pollOptionsMax:
		return fmt.Errorf("%w: a Zalo poll needs a question and %d to %d answers", bridge.ErrNotAllowed, pollOptionsMin, pollOptionsMax)
	}
	for _, o := range p.Options {
		if strings.TrimSpace(o) == "" {
			return fmt.Errorf("%w: an answer of the poll is empty", bridge.ErrNotAllowed)
		}
	}
	return nil
}

// sendPoll makes the owner's poll in a group. Zalo answers with the poll, not with the message
// that posts it: that message is waited for among what the listener hears, then looked for in
// the group's newest page. A poll is never made twice for one RandomID: a retry of a call that
// may have made it, which neither finds, is refused (errUnsure).
func (a *Adapter) sendPoll(ctx context.Context, acct bridge.Account, m bridge.OutMessage) (bridge.SentRef, error) {
	if err := checkPoll(m); err != nil {
		return bridge.SentRef{}, err
	}
	to, _, _ := target(m.Conversation)
	st := a.sendStateFor(acct.ID)
	select {
	case st.turn <- struct{}{}:
	case <-ctx.Done():
		return bridge.SentRef{}, ctx.Err()
	}
	defer func() { <-st.turn }()
	if ref, ok := st.polls[m.RandomID]; ok {
		if ref.made != nil {
			return *ref.made, nil
		}
		return bridge.SentRef{}, fmt.Errorf("%w (an earlier try made a poll whose message was not found)", errUnsure)
	}
	if !m.RetrySince.IsZero() {
		return bridge.SentRef{}, fmt.Errorf("%w (polls are not matched against the group's history)", errUnsure)
	}
	side := a.sidecarOf(acct.ID)
	if side == nil {
		return bridge.SentRef{}, errNotListening
	}
	if err := a.waitGap(ctx, st); err != nil {
		return bridge.SentRef{}, err
	}
	st.lastSend = a.now()
	st.rememberPollTry(m.RandomID, nil)
	ev, err := side.request(ctx, command{Cmd: cmdPollCreate, ID: a.nextRequestID(), To: to, Question: m.Poll.Question,
		Options: m.Poll.Options, Multiple: m.Poll.Multiple, Anonymous: !m.Poll.Public}, a.timing.sendAnswer)
	if err != nil {
		return bridge.SentRef{}, fmt.Errorf("zalo: whether the poll was made is not known: %w", err)
	}
	if ev.Ev != evPollDone || ev.Poll == nil || !pollIDPattern.MatchString(string(ev.Poll.ID)) {
		code := safeCode(string(ev.Code))
		if ev.Ev != evSendError {
			code = "unclear"
		}
		nothingCreated, err := sendError(code, safeCode(string(ev.ZaloCode)))
		a.logger.Warn("zalo poll not made", "code", code, "zalo_code", safeCode(string(ev.ZaloCode)), "created", !nothingCreated)
		if nothingCreated {
			delete(st.polls, m.RandomID)
		}
		return bridge.SentRef{}, err
	}
	pollID := string(ev.Poll.ID)
	heard := a.heardFor(acct.ID)
	msgID := heard.awaitPollMessage(ctx, pollID, a.timing.sendAnswer)
	if msgID == "" {
		if page, err := a.readHistory(ctx, side, m.Conversation); err == nil {
			for _, h := range page.messages {
				if string(h.PollID) == pollID && zaloID.MatchString(string(h.MsgID)) {
					msgID = string(h.MsgID)
					heard.rememberPoll(pollID, msgID)
					break
				}
			}
		}
	}
	if msgID == "" {
		a.logger.Warn("zalo poll made, its message not found")
		return bridge.SentRef{}, errors.New("zalo: the poll was made in Zalo but its message was not seen; it comes in with the group's messages")
	}
	ref := bridge.SentRef{IDs: []string{msgID}, Date: a.now(), PollRef: pollID}
	st.rememberPollTry(m.RandomID, &ref)
	return ref, nil
}

// pollTry is a poll send of one RandomID: made is the poll's message once known.
type pollTry struct {
	made *bridge.SentRef
}

// maxPollTries bounds the poll sends remembered per account.
const maxPollTries = 256

// rememberPollTry records a poll send of rid (made nil while its outcome is not known);
// the oldest are forgotten past maxPollTries. Called in the sending turn.
func (st *sendState) rememberPollTry(rid int64, made *bridge.SentRef) {
	if rid == 0 {
		return
	}
	if st.polls == nil {
		st.polls = map[int64]pollTry{}
	}
	if _, ok := st.polls[rid]; !ok {
		st.pollOrder = append(st.pollOrder, rid)
		if len(st.pollOrder) > maxPollTries {
			delete(st.polls, st.pollOrder[0])
			st.pollOrder = st.pollOrder[1:]
		}
	}
	st.polls[rid] = pollTry{made: made}
}
