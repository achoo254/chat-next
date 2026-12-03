package engine_test

import (
	"context"
	"fmt"
	"slices"
	"testing"
	"time"

	"app.local/server/internal/bridge"
	"app.local/server/internal/chat"
)

func TestMentionsOfTheOwnerFollowTheOtherAppAndSeeingOneInChatTellsIt(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	// A live message that mentions the owner arrives unread.
	conv := e.group("g1")
	e.fake.AddHistory("g1", e.msg("m1", lan, "tin 1", 1), e.msg("m2", lan, "tin 2", 2))
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"tin 1", "tin 2"})
	e.eventually(func() bool { return e.backfillDone(chatID) }, func() string { return "backfill not done" })
	m3 := e.msg("m3", lan, "@tôi xem nhé", 3)
	m3.Conversation, m3.Mention = "g1", bridge.MentionUnread
	e.fake.Push(bridge.Event{Message: &m3})
	e.waitTexts(chatID, []string{"tin 1", "tin 2", "@tôi xem nhé"})
	unread := func() []int64 {
		seqs, err := e.chat.GetUnreadMentions(ctx, e.owner, chatID, 0)
		if err != nil {
			t.Fatal(err)
		}
		return seqs
	}
	if got := unread(); !slices.Equal(got, []int64{e.seqOf(chatID, "m3")}) {
		t.Fatalf("unread mentions = %v", got)
	}
	// The other app says the owner saw m3 there but not m1 (read past without seeing it).
	e.fake.SetUnreadMentions("g1", "m1")
	want := []int64{e.seqOf(chatID, "m1")}
	e.eventually(func() bool { return slices.Equal(unread(), want) }, func() string { return fmt.Sprintf("unread = %v, want %v", unread(), want) })
	// Seeing m1 in Chat tells the other app, in a chat that sends back.
	if err := e.chat.SetImportedDirection(ctx, e.owner, chatID, chat.DirectionBoth); err != nil {
		t.Fatal(err)
	}
	if _, err := e.chat.ReadMentions(ctx, e.owner, chatID, want); err != nil {
		t.Fatal(err)
	}
	e.eventually(func() bool { return len(e.fake.UnreadMentionsOf("g1")) == 0 },
		func() string { return fmt.Sprintf("the other app still has %v", e.fake.UnreadMentionsOf("g1")) })
	// A look at the other app that crossed the read does not bring it back.
	e.eventually(func() bool { return len(unread()) == 0 }, func() string { return fmt.Sprintf("unread mentions after seeing it = %v", unread()) })
	time.Sleep(300 * time.Millisecond)
	if got := unread(); len(got) != 0 {
		t.Fatalf("unread mentions came back: %v", got)
	}
}

func TestAMentionSeenInTheOtherAppLeavesChatWithoutWaitingForTheDialogPoll(t *testing.T) {
	e := newEnv(t)
	e.statePoll = time.Hour // only the event can clear the mention in time
	ctx := context.Background()
	conv := e.group("g1")
	e.fake.AddHistory("g1", e.msg("m1", lan, "tin 1", 1))
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"tin 1"})
	e.eventually(func() bool { return e.backfillDone(chatID) }, func() string { return "backfill not done" })
	m2 := e.msg("m2", lan, "@tôi xem nhé", 2)
	m2.Conversation, m2.Mention = "g1", bridge.MentionUnread
	e.fake.SetUnreadMentions("g1", "m2")
	e.fake.Push(bridge.Event{Message: &m2})
	unread := func() []int64 {
		seqs, err := e.chat.GetUnreadMentions(ctx, e.owner, chatID, 0)
		if err != nil {
			t.Fatal(err)
		}
		return seqs
	}
	e.eventually(func() bool { return len(unread()) == 1 }, func() string { return fmt.Sprintf("unread mentions = %v", unread()) })
	// The owner sees m2 on another device; the app does not say in which chat.
	e.fake.SetUnreadMentions("g1")
	e.fake.Push(bridge.Event{ContentsSeen: &bridge.ContentsSeen{IDs: []string{"m2"}}})
	e.eventually(func() bool { return len(unread()) == 0 }, func() string { return fmt.Sprintf("unread mentions after seeing it there = %v", unread()) })
}

// A mention by id points at the person even when nothing in this run named them:
// they wrote only in another chat before the process started, the message does not
// carry them along, and the owner is named by the account's id in the other app.
func TestAMentionByIdPointsAtAKnownPersonAndTheOwnerAfterARestart(t *testing.T) {
	e := newEnv(t)
	g1, g2 := e.group("g1"), e.group("g2")
	early := e.msg("m1", lan, "chào", 1)
	early.Conversation = "g2"
	e.fake.AddHistory("g2", early)
	chat2 := e.enable(g2, 100)
	e.waitTexts(chat2, []string{"chào"})
	var lanID int64
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT user_id FROM external_users WHERE account_id = $1 AND external_user_id = $2`,
		e.account, lan.ID).Scan(&lanID); err != nil {
		t.Fatal(err)
	}
	// Enabling g1 starts a new process: nothing is remembered from the run above.
	chat1 := e.enable(g1, 100)
	e.eventually(func() bool { return e.backfillDone(chat1) }, func() string { return "no backfill" })
	m := e.msg("m2", minh, "@Lan @Chủ xem", 2)
	m.Entities = []bridge.Entity{{Kind: "mention", Offset: 0, Length: 4, Mention: lan.ID}, {Kind: "mention", Offset: 5, Length: 4, Mention: "fake-user-1"}}
	e.fake.Push(bridge.Event{Message: &m})
	e.waitTexts(chat1, []string{"@Lan @Chủ xem"})
	got := e.mentionsOf(chat1, e.seqOf(chat1, "m2"))
	if len(got) != 2 || got[0] != lanID || got[1] != e.owner {
		t.Fatalf("mentions = %v, want [%d %d]", got, lanID, e.owner)
	}
}

// A mention by id of someone Chat has never met stays plain text: there is no
// name to make a person of, and no one else is pointed at instead.
func TestAMentionByIdOfSomeoneNeverMetStaysText(t *testing.T) {
	e := newEnv(t)
	g1 := e.group("g1")
	chat1 := e.enable(g1, 100)
	e.eventually(func() bool { return e.backfillDone(chat1) }, func() string { return "no backfill" })
	m := e.msg("m1", minh, "@Ai đó", 1)
	m.Entities = []bridge.Entity{{Kind: "mention", Offset: 0, Length: 6, Mention: "u-stranger"}}
	e.fake.Push(bridge.Event{Message: &m})
	e.waitTexts(chat1, []string{"@Ai đó"})
	if got := e.mentionsOf(chat1, e.seqOf(chat1, "m1")); len(got) != 0 {
		t.Fatalf("mentions = %v, want none", got)
	}
}

// An edit that adds a mention keeps it, even of someone who never wrote in that chat.
func TestAnEditThatAddsAMentionByIdKeepsIt(t *testing.T) {
	e := newEnv(t)
	g1, g2 := e.group("g1"), e.group("g2")
	early := e.msg("m1", lan, "chào", 1)
	early.Conversation = "g2"
	e.fake.AddHistory("g2", early)
	chat2 := e.enable(g2, 100)
	e.waitTexts(chat2, []string{"chào"})
	e.fake.AddHistory("g1", e.msg("m2", minh, "xem", 2))
	chat1 := e.enable(g1, 100)
	e.waitTexts(chat1, []string{"xem"})
	e.eventually(func() bool { return e.backfillDone(chat1) }, func() string { return "no backfill" })
	edited := e.msg("m2", minh, "@Lan xem", 2)
	edited.Version = 2
	edited.Entities = []bridge.Entity{{Kind: "mention", Offset: 0, Length: 4, Mention: lan.ID}}
	e.fake.Push(bridge.Event{Edit: &bridge.Edit{Message: edited}})
	e.waitTexts(chat1, []string{"@Lan xem"})
	if got := e.mentionsOf(chat1, e.seqOf(chat1, "m2")); len(got) != 1 || got[0] == 0 || got[0] == e.owner {
		t.Fatalf("mentions after the edit = %v", got)
	}
}
