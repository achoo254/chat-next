package engine_test

import (
	"context"
	"fmt"
	"slices"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/bridge"
	"app.local/server/internal/chat"
)

// hasKey reports whether the fake was named the poll key k.
func hasKey(keys []bridge.PollKey, k bridge.PollKey) bool { return slices.Contains(keys, k) }

func TestAPollTheOtherAppNamesApartFromItsMessageIsNamedByThatRefInEveryCall(t *testing.T) {
	e := newEnv(t)
	conv := e.group("g1")
	poll := e.msg("p1", lan, "", 1)
	poll.Poll = &bridge.Poll{Question: "Đi đâu?", Options: []string{"Biển", "Núi"}, Ref: "zp1",
		Results: bridge.PollResults{Counts: []int{1, 0}, Voters: 1, OwnerKnown: true}}
	e.fake.AddHistory("g1", poll, e.msg("m2", lan, "tin 2", 2))
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"tin 2"})
	if err := e.chat.SetImportedDirection(context.Background(), e.owner, chatID, chat.DirectionBoth); err != nil {
		t.Fatal(err)
	}
	seq := e.seqOf(chatID, "p1")
	want := bridge.PollKey{ID: "p1", Ref: "zp1"}
	// The open poll is read on a look by its ref.
	e.eventually(func() bool { return hasKey(e.fake.PollKeys(), want) }, func() string { return fmt.Sprint(e.fake.PollKeys()) })
	// The owner's vote goes out with it too.
	e.vote(chatID, seq, 1)
	e.eventually(func() bool { return fmt.Sprint(e.fake.PollCalls()) == "[g1/p1:vote:1]" }, func() string { return fmt.Sprint(e.fake.PollCalls()) })
	for _, k := range e.fake.PollKeys() {
		if k.ID == "p1" && k.Ref != "zp1" {
			t.Fatalf("poll named without its ref: %v", e.fake.PollKeys())
		}
	}
}

func TestThePollRefOfAPollChatSendsIsKeptForItsClosing(t *testing.T) {
	e := newEnv(t)
	e.fake.PollRefPrefix = "zp"
	chatID, _ := e.twoWayWithPoll()
	resp, err := e.chat.SendPoll(context.Background(), e.owner, &appv1.SendPollRequest{ChatId: chatID, Question: "q", Options: []string{"a", "b"}})
	if err != nil {
		t.Fatal(err)
	}
	seq := resp.GetMessage().GetSeq()
	e.waitOutbox(chatID, seq, "send", "sent")
	var ext string
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT external_msg_id FROM external_messages WHERE chat_id = $1 AND seq = $2`, chatID, seq).Scan(&ext); err != nil {
		t.Fatal(err)
	}
	if _, err := e.chat.ClosePoll(context.Background(), e.owner, &appv1.ClosePollRequest{ChatId: chatID, Seq: seq}); err != nil {
		t.Fatal(err)
	}
	want := bridge.PollKey{ID: ext, Ref: "zp" + ext}
	e.eventually(func() bool { return hasKey(e.fake.PollKeys(), want) }, func() string { return fmt.Sprint(e.fake.PollKeys()) })
}

// mentionsOf lists the users the mention entities of a message of Chat point at.
func (e *env) mentionsOf(chatID, seq int64) []int64 {
	e.t.Helper()
	resp, err := e.chat.GetHistory(context.Background(), e.owner, &appv1.GetHistoryRequest{ChatId: chatID})
	if err != nil {
		e.t.Fatal(err)
	}
	var out []int64
	for _, m := range resp.GetMessages() {
		if m.GetSeq() != seq {
			continue
		}
		for _, ent := range m.GetEntities() {
			if ent.GetType() == appv1.EntityType_ENTITY_TYPE_MENTION_NAME {
				out = append(out, ent.GetUserId())
			}
		}
	}
	return out
}

func TestAMentionOfSomeoneWhoNeverWroteAndOfTheOwnerPointsAtThem(t *testing.T) {
	e := newEnv(t)
	conv := e.group("g1")
	hoa := bridge.Participant{ID: "u-hoa", Name: "Hoa", NameUnknown: true}
	m := e.msg("m1", lan, "@Hoa @Chủ đi ăn", 1)
	m.Entities = []bridge.Entity{{Kind: "mention", Offset: 0, Length: 4, Mention: "u-hoa"}, {Kind: "mention", Offset: 5, Length: 4, Mention: "me"}}
	m.Mentioned = []bridge.Participant{hoa, {ID: "me", Name: "Chủ", IsSelf: true}}
	e.fake.AddHistory("g1", m)
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"@Hoa @Chủ đi ăn"})
	got := e.mentionsOf(chatID, e.seqOf(chatID, "m1"))
	if len(got) != 2 || got[1] != e.owner || got[0] == e.owner || got[0] == 0 {
		t.Fatalf("mentions = %v (owner %d)", got, e.owner)
	}
	var name string
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT u.name FROM users u JOIN external_users x ON x.user_id = u.id
		WHERE x.account_id = $1 AND x.external_user_id = 'u-hoa'`, e.account).Scan(&name); err != nil || name != "Hoa" {
		t.Fatalf("puppet of the one mentioned = %q, %v", name, err)
	}
}
