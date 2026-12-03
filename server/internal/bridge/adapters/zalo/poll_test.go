package zalo

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"

	"app.local/server/internal/bridge"
)

// zaloPoll is a poll as the sidecar reads it: Phở has Lan (501) and Minh (502), Bún the owner (999).
func zaloPoll(id string, closed bool) pollWire {
	return pollWire{ID: looseString(id), Question: "Ăn gì?", Creator: "501", Voters: 3, Closed: closed, Options: []pollOptionWire{
		{Text: "Phở", Votes: 2, VoterUIDs: []looseString{"501", "502"}},
		{Text: "Bún", Votes: 1, Voted: true, VoterUIDs: []looseString{"999"}},
	}}
}

func TestAPollMessageComesInAsAPollNamedByItsPollID(t *testing.T) {
	now := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	poll := zaloPoll("4242", false)
	ev := wireEvent{Thread: threadGroup, GroupID: "900", GroupName: "Nhà", MsgID: "1", UIDFrom: "501", IDTo: "900", DName: "Lan",
		MsgType: msgTypePoll, Content: []byte(`{"params":"{\"pollId\":4242}"}`), PollID: "4242", Poll: &poll}
	m, _, err := mapMessage(ev, now)
	if err != nil {
		t.Fatal(err)
	}
	withPoll(&m, ev, "999")
	p := m.Poll
	if p == nil || m.Text != "" || p.Question != "Ăn gì?" || !slices.Equal(p.Options, []string{"Phở", "Bún"}) || p.Ref != "4242" || !p.Public || p.Multiple {
		t.Fatalf("poll = %+v, text %q", p, m.Text)
	}
	r := p.Results
	if !slices.Equal(r.Counts, []int{2, 1}) || r.Voters != 3 || !r.OwnerKnown || !slices.Equal(r.Chosen, []int{1}) || r.Closed {
		t.Fatalf("results = %+v", r)
	}
	// Who chose what, the owner left to Chosen.
	if !r.VotesKnown || !r.VotesComplete || len(r.Votes) != 2 || r.Votes[0].From.ID != "501" || !slices.Equal(r.Votes[1].Options, []int{0}) {
		t.Fatalf("votes = %+v", r.Votes)
	}

	// An anonymous poll names nobody; a poll the sidecar could not read is the label.
	anon := zaloPoll("4243", false)
	anon.Anonymous = true
	for i := range anon.Options {
		anon.Options[i].VoterUIDs = nil
	}
	if p, _ := mapPoll(anon, "999"); p.Public || p.Results.VotesKnown || p.Results.Votes != nil {
		t.Fatalf("anonymous poll = %+v", p)
	}
	unread := ev
	unread.Poll = nil
	m, _, _ = mapMessage(unread, now)
	withPoll(&m, unread, "999")
	if m.Poll != nil || m.Text != labelPoll {
		t.Fatalf("unread poll = %+v", m)
	}
}

func TestMentionsOfAGroupMessagePointAtThePeopleAndTheOwner(t *testing.T) {
	ev := wireEvent{Thread: threadGroup, GroupID: "900", MsgID: "1", UIDFrom: "501", IDTo: "900", DName: "Lan",
		MsgType: msgTypeText, Content: []byte(`"😀 @Hoa @Chủ @All ăn"`), Mentions: []mentionWire{
			{UID: "502", Pos: 3, Len: 4}, {UID: "999", Pos: 8, Len: 4}, {UID: "-1", Pos: 13, Len: 4}, {UID: "503", Pos: 40, Len: 3},
		}}
	m, _, err := mapMessage(ev, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	withMentions(&m, ev, "999")
	want := []bridge.Entity{{Kind: "mention", Offset: 3, Length: 4, Mention: "502"}, {Kind: "mention", Offset: 8, Length: 4, Mention: "999"},
		{Kind: bridge.KindMentionAll, Offset: 13, Length: 4}}
	if !slices.Equal(m.Entities, want) {
		t.Fatalf("entities = %+v", m.Entities)
	}
	if len(m.Mentioned) != 2 || m.Mentioned[0] != (bridge.Participant{ID: "502", Name: "Hoa", NameUnknown: true}) ||
		m.Mentioned[1] != (bridge.Participant{ID: "999", IsSelf: true}) {
		t.Fatalf("mentioned = %+v", m.Mentioned)
	}
}

func TestMentionsOfATextGoOutOnlyToAGroup(t *testing.T) {
	m := bridge.OutMessage{Conversation: "g900", Text: "@Hoa ơi @all", Entities: []bridge.Entity{
		{Kind: "mention", Offset: 0, Length: 4, Mention: "502"}, {Kind: "bold", Offset: 0, Length: 2}, {Kind: "mention", Offset: 5, Length: 9, Mention: "503"},
		{Kind: bridge.KindMentionAll, Offset: 8, Length: 4},
	}}
	if got := outMentions(m); !slices.Equal(got, []mentionWire{{UID: "502", Pos: 0, Len: 4}, {UID: mentionEveryone, Pos: 8, Len: 4}}) {
		t.Fatalf("mentions = %+v", got)
	}
	m.Conversation = "500"
	if got := outMentions(m); got != nil {
		t.Fatalf("1-1 mentions = %+v", got)
	}
}

// pollSim answers poll commands like Zalo: one poll 4242 in group 900, posted by message 7000.
type pollSim struct {
	mu       sync.Mutex
	poll     pollWire
	cmds     []command
	echo     bool   // poll_create posts the poll's message on the listener
	failCode string // the next write is answered with this send_error code
}

func (s *pollSim) handle(p *fakeProcess, c command) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cmds = append(s.cmds, c)
	answer := func(ev string, body map[string]any) {
		body["ev"], body["id"] = ev, c.ID
		line, _ := json.Marshal(body)
		p.emit(string(line))
	}
	if c.Cmd != cmdPollRead && s.failCode != "" {
		p.emit(fmt.Sprintf(`{"ev":"send_error","id":%q,"code":%q}`, c.ID, s.failCode))
		s.failCode = ""
		return
	}
	switch c.Cmd {
	case cmdPollRead:
		answer(evPollRead, map[string]any{"polls": map[string]pollWire{string(s.poll.ID): s.poll}})
	case cmdPollVote:
		answer(evPollDone, map[string]any{"poll": s.poll})
	case cmdPollLock:
		s.poll.Closed = true
		answer(evPollDone, map[string]any{"poll": s.poll})
	case cmdPollCreate:
		if s.echo {
			poll, _ := json.Marshal(s.poll)
			p.emit(fmt.Sprintf(`{"ev":"message","thread":"group","groupId":"900","groupName":"Nhà","self":true,"msgType":"group.poll",`+
				`"content":{},"msgId":"7000","cliMsgId":"1","uidFrom":"999","idTo":"900","pollId":"4242","poll":%s}`, poll))
		}
		answer(evPollDone, map[string]any{"poll": s.poll})
	}
}

func (s *pollSim) commands() []command {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.cmds)
}

func pollAccount(t *testing.T, s *pollSim) *Adapter {
	t.Helper()
	z := newZaloSim(t)
	z.pollCmd = s.handle
	a, _, _ := simAccount(t, z, false)
	a.timing.sendAnswer = 300 * time.Millisecond
	return a
}

func TestPollResultsAreReadByPollIDAndNamedByTheirMessage(t *testing.T) {
	s := &pollSim{poll: zaloPoll("4242", false)}
	a := pollAccount(t, s)
	ctx := context.Background()
	got, err := a.PollResults(ctx, testAccount, "g900", []bridge.PollKey{{ID: "7000", Ref: "4242"}, {ID: "7001"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].Conversation != "g900" || got[0].ID != "7000" || !slices.Equal(got[0].Counts, []int{2, 1}) {
		t.Fatalf("results = %+v", got)
	}
	if cmds := s.commands(); len(cmds) != 1 || !slices.Equal(cmds[0].Polls, []string{"4242"}) {
		t.Fatalf("commands = %+v", cmds)
	}
	// A 1-1 chat has no polls: nothing is asked.
	if got, err := a.PollResults(ctx, testAccount, "500", []bridge.PollKey{{ID: "1", Ref: "4242"}}); err != nil || got != nil {
		t.Fatalf("1-1 results = %+v, %v", got, err)
	}
}

func TestTheOwnersVoteAndClosingGoOutByPollID(t *testing.T) {
	s := &pollSim{poll: zaloPoll("4242", false)}
	a := pollAccount(t, s)
	ctx := context.Background()
	key := bridge.PollKey{ID: "7000", Ref: "4242"}
	if err := a.VotePoll(ctx, testAccount, "g900", key, []int{0}); err != nil {
		t.Fatal(err)
	}
	if err := a.ClosePoll(ctx, testAccount, "g900", key); err != nil {
		t.Fatal(err)
	}
	cmds := s.commands()
	if len(cmds) != 2 || cmds[0].Cmd != cmdPollVote || cmds[0].Poll != "4242" || fmt.Sprint(cmds[0].Options) != "[0]" || cmds[1].Cmd != cmdPollLock {
		t.Fatalf("commands = %+v", cmds)
	}
	// Zalo refusing a vote is final; a poll without its poll id cannot be voted in.
	s.mu.Lock()
	s.failCode = "poll_refused"
	s.mu.Unlock()
	if err := a.VotePoll(ctx, testAccount, "g900", key, []int{1}); !errors.Is(err, bridge.ErrNotAllowed) {
		t.Fatalf("refused vote = %v", err)
	}
	if err := a.VotePoll(ctx, testAccount, "g900", bridge.PollKey{ID: "7000"}, []int{1}); !errors.Is(err, bridge.ErrNotAllowed) {
		t.Fatalf("vote without a poll id = %v", err)
	}
	// Closing a poll already closed succeeds though Zalo refuses it.
	s.mu.Lock()
	s.failCode = "refused"
	s.mu.Unlock()
	if err := a.ClosePoll(ctx, testAccount, "g900", key); err != nil {
		t.Fatalf("closing a closed poll = %v", err)
	}
}

func TestAPollChatSendsIsMadeInTheGroupAndNamedByItsMessage(t *testing.T) {
	s := &pollSim{poll: zaloPoll("4242", false), echo: true}
	a := pollAccount(t, s)
	m := bridge.OutMessage{Conversation: "g900", RandomID: 5, Poll: &bridge.OutPoll{Question: "Ăn gì?", Options: []string{"Phở", "Bún"}, Public: true}}
	ref, err := send(t, a, m)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(ref.IDs, []string{"7000"}) || ref.PollRef != "4242" {
		t.Fatalf("ref = %+v", ref)
	}
	cmds := s.commands()
	if len(cmds) != 1 || cmds[0].Cmd != cmdPollCreate || cmds[0].To != "900" || cmds[0].Question != "Ăn gì?" || cmds[0].Anonymous {
		t.Fatalf("commands = %+v", cmds)
	}
	// The same RandomID answers with the same poll, nothing made again.
	if again, err := send(t, a, m); err != nil || !slices.Equal(again.IDs, ref.IDs) || len(s.commands()) != 1 {
		t.Fatalf("again = %+v, %v; commands %d", again, err, len(s.commands()))
	}
	// A poll outside a group, or a quiz, is refused before anything goes out.
	for _, bad := range []bridge.OutMessage{
		{Conversation: "500", RandomID: 6, Poll: &bridge.OutPoll{Question: "q", Options: []string{"a", "b"}}},
		{Conversation: "g900", RandomID: 7, Poll: &bridge.OutPoll{Question: "q", Options: []string{"a", "b"}, Quiz: true}},
		{Conversation: "g900", RandomID: 8, Poll: &bridge.OutPoll{Question: "q", Options: []string{"a"}}},
	} {
		if _, err := send(t, a, bad); !errors.Is(err, bridge.ErrNotAllowed) {
			t.Fatalf("%+v: err = %v", bad, err)
		}
	}
	// A retry of a call that may have made a poll is not made again.
	retry := bridge.OutMessage{Conversation: "g900", RandomID: 9, RetrySince: time.Now(), Poll: m.Poll}
	if _, err := send(t, a, retry); !errors.Is(err, errUnsure) {
		t.Fatalf("retry = %v", err)
	}
	if len(s.commands()) != 1 {
		t.Fatalf("commands = %+v", s.commands())
	}
}

func TestAPollMadeWhoseMessageIsNeverSeenIsNotMadeAgain(t *testing.T) {
	s := &pollSim{poll: zaloPoll("4242", false)}
	a := pollAccount(t, s)
	m := bridge.OutMessage{Conversation: "g900", RandomID: 5, Poll: &bridge.OutPoll{Question: "Ăn gì?", Options: []string{"Phở", "Bún"}}}
	if _, err := send(t, a, m); err == nil || errors.Is(err, bridge.ErrNotAllowed) {
		t.Fatalf("err = %v, want an open outcome", err)
	}
	if _, err := send(t, a, m); !errors.Is(err, errUnsure) {
		t.Fatalf("again = %v", err)
	}
	if n := len(s.commands()); n != 1 {
		t.Fatalf("poll_create sent %d times", n)
	}
}

func TestAPollEventOfAPollHeardHereIsTold(t *testing.T) {
	h := newHeardAccount(time.Now)
	h.rememberPoll("4242", "7000")
	a, _ := newTestAdapter(t, nil)
	poll := zaloPoll("4242", true)
	out := make(chan bridge.Event, 1)
	if err := a.deliverPoll(context.Background(), h, "999", wireEvent{Ev: evPoll, GroupID: "900", PollID: "4242", Poll: &poll}, out); err != nil {
		t.Fatal(err)
	}
	ev := <-out
	if ev.Poll == nil || ev.Poll.Conversation != "g900" || ev.Poll.ID != "7000" || !ev.Poll.Closed {
		t.Fatalf("event = %+v", ev.Poll)
	}
	// One whose message was not heard is left to the engine's timer.
	if err := a.deliverPoll(context.Background(), h, "999", wireEvent{Ev: evPoll, GroupID: "900", PollID: "1", Poll: &poll}, out); err != nil || len(out) != 0 {
		t.Fatalf("unknown poll told: %v", err)
	}
}

func TestAVoteNoticeOfAPollChangesItsResultsAndAddsNoMessage(t *testing.T) {
	a, _ := newTestAdapter(t, nil)
	heard := a.heardFor(testAccount.ID)
	heard.rememberPoll("4242", "7000")
	poll := zaloPoll("4242", false)
	vote := wireEvent{Ev: evMessage, Thread: threadGroup, GroupID: "900", MsgID: "7100", UIDFrom: "502", IDTo: "900", DName: "Minh",
		MsgType: msgTypePoll, Content: []byte(`{"action":"vote","params":"{\"pollId\":4242}"}`), PollID: "4242", Poll: &poll}
	out := make(chan bridge.Event, 2)
	if err := a.deliver(context.Background(), heard, a.sendStateFor(testAccount.ID).log, "999", vote, out); err != nil {
		t.Fatal(err)
	}
	if len(out) != 1 {
		t.Fatalf("events = %d, want the poll's results only", len(out))
	}
	ev := <-out
	if ev.Message != nil || ev.Poll == nil || ev.Poll.ID != "7000" || !slices.Equal(ev.Poll.Counts, []int{2, 1}) {
		t.Fatalf("event = %+v", ev)
	}
	// The poll itself ("create", or no action) is a message.
	create := vote
	create.MsgID, create.Content = "7000", []byte(`{"action":"create","params":"{\"pollId\":4242}"}`)
	if isPollNotice(create) || !isPollNotice(vote) {
		t.Fatal("create taken for a notice, or vote not")
	}
	create.Content = []byte(`{}`)
	if isPollNotice(create) {
		t.Fatal("a poll message without an action was taken for a notice")
	}
}
