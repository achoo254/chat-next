package chat

import (
	"context"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
)

// forumWithTwoTopics is a Telegram forum of owner with a person of the other
// app, General and one more topic; the person's id and the second topic.
func (h *harness) forumWithTwoTopics(owner int64) (chatID, lan, infra int64) {
	h.t.Helper()
	chatID = h.forumCopy(owner)
	lan = h.puppet(chatID, "lan")
	if err := h.importInto(chatID, owner, func(it *ImportTx) error {
		var err error
		infra, err = it.CreateTopic(context.Background(), TopicImport{Title: "Hạ tầng"})
		return err
	}); err != nil {
		h.t.Fatal(err)
	}
	return chatID, lan, infra
}

// arriveIn imports a message of a person of the other app into a topic of a
// linked forum of owner; its seq.
func (h *harness) arriveIn(chatID, owner, from, topicID int64, text string) int64 {
	h.t.Helper()
	var seqs []int64
	err := h.importInto(chatID, owner, func(it *ImportTx) error {
		var err error
		seqs, err = it.Append(context.Background(), []ImportMessage{{FromID: from, Date: time.Now(), Text: text, Notify: true, TopicID: topicID}})
		return err
	})
	if err != nil || len(seqs) != 1 {
		h.t.Fatalf("import: %v %v", seqs, err)
	}
	return seqs[0]
}

func (h *harness) inboxLevelOf(me, chatID int64) appv1.InboxLevel {
	h.t.Helper()
	d, _ := h.dialogOf(me, chatID)
	if d == nil {
		h.t.Fatalf("chat %d not in the list of %d", chatID, me)
	}
	return d.GetInboxLevel()
}

// In a forum the read position is per topic: the level stays while a topic
// still has an unread message, goes once every topic is read (here, or in the
// other app one topic at a time), and a level that comes when every topic is
// read is not kept, whatever the chat-wide position says.
func TestForumInboxLevelFollowsTheReadPositionOfEachTopic(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	a := h.user("a")
	chatID, lan, infra := h.forumWithTwoTopics(a)
	now := appv1.InboxLevel_INBOX_LEVEL_NOW
	none := appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED

	// Read in the other app, one topic at a time.
	inGeneral := h.arriveIn(chatID, a, lan, generalTopicID, "Anh xem giúp em hợp đồng nhé?")
	inInfra := h.arriveIn(chatID, a, lan, infra, "Máy chủ đầy ổ rồi anh")
	if got, err := h.svc.SetInboxLevel(ctx, a, chatID, InboxNow, 0.9); err != nil || !got.Applied {
		t.Fatalf("level = %+v, %v", got, err)
	}
	topicRead := func(topicID, seq int64) {
		t.Helper()
		if err := h.importInto(chatID, a, func(it *ImportTx) error {
			_, err := it.MarkOwnerTopicRead(ctx, topicID, seq)
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	topicRead(infra, inInfra)
	if got := h.inboxLevelOf(a, chatID); got != now {
		t.Fatalf("General still unread, level = %v", got)
	}
	topicRead(generalTopicID, inGeneral)
	if got := h.inboxLevelOf(a, chatID); got != none {
		t.Fatalf("every topic read in the other app, level = %v", got)
	}
	// The chat-wide position never moved, yet nothing waits: a late level is not kept.
	if late, err := h.svc.SetInboxLevel(ctx, a, chatID, InboxNow, 0.9); err != nil || late.Applied || late.Level != InboxNone {
		t.Fatalf("after every topic was read = %+v, %v", late, err)
	}

	// Read here: reading the topic with the newest message leaves the other one unread.
	inGeneral = h.arriveIn(chatID, a, lan, generalTopicID, "Còn hợp đồng nữa anh")
	inInfra = h.arriveIn(chatID, a, lan, infra, "Ổ đầy lại rồi")
	if _, err := h.svc.ReadHistory(ctx, a, chatID, inInfra, infra); err != nil {
		t.Fatal(err)
	}
	// General is unread, though the newest message of the chat was read.
	if got, err := h.svc.SetInboxLevel(ctx, a, chatID, InboxNow, 0.9); err != nil || !got.Applied || got.Level != InboxNow {
		t.Fatalf("General unread = %+v, %v", got, err)
	}
	if _, err := h.svc.ReadHistory(ctx, a, chatID, inInfra, infra); err != nil {
		t.Fatal(err)
	}
	if got := h.inboxLevelOf(a, chatID); got != now {
		t.Fatalf("reading the read topic again, level = %v", got)
	}
	if _, err := h.svc.ReadHistory(ctx, a, chatID, inGeneral, generalTopicID); err != nil {
		t.Fatal(err)
	}
	if got := h.inboxLevelOf(a, chatID); got != none {
		t.Fatalf("every topic read here, level = %v", got)
	}

	// Reading the whole forum at once clears it too.
	h.arriveIn(chatID, a, lan, generalTopicID, "Anh ơi?")
	last := h.arriveIn(chatID, a, lan, infra, "Gấp lắm")
	if _, err := h.svc.SetInboxLevel(ctx, a, chatID, InboxLater, 0.9); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.ReadHistory(ctx, a, chatID, last, 0); err != nil {
		t.Fatal(err)
	}
	if got := h.inboxLevelOf(a, chatID); got != none {
		t.Fatalf("the whole forum read, level = %v", got)
	}

	// The other app reading the chat as a whole moves no topic: the level stays.
	h.arriveIn(chatID, a, lan, infra, "Thêm một việc")
	newest := h.arriveIn(chatID, a, lan, generalTopicID, "Và việc nữa")
	if _, err := h.svc.SetInboxLevel(ctx, a, chatID, InboxNow, 0.9); err != nil {
		t.Fatal(err)
	}
	if err := h.importInto(chatID, a, func(it *ImportTx) error {
		_, err := it.MarkOwnerRead(ctx, newest)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if got := h.inboxLevelOf(a, chatID); got != now {
		t.Fatalf("chat-wide read in the other app, level = %v", got)
	}
	if d, _ := h.dialogOf(a, chatID); d.GetUnreadCount() == 0 {
		t.Fatalf("topics still unread, dialog = %v", d)
	}
}
