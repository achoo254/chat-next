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
