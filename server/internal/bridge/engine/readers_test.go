package engine_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"connectrpc.com/connect"

	"app.local/server/internal/bridge"
)

func TestGroupReadMovesTheOwnersOutboxPosition(t *testing.T) {
	e := newEnv(t)
	conv := e.group("g1")
	e.fake.AddHistory("g1", e.msg("1", lan, "chào cả nhóm", 0), e.msg("2", me, "chào Lan", 1), e.msg("4", me, "họp chưa", 2))
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"chào cả nhóm", "chào Lan", "họp chưa"})
	e.eventually(func() bool { return e.backfillDone(chatID) }, func() string { return "no backfill" })
	outbox := func() (pos, seqOfFirst int64) {
		if err := e.st.Pool().QueryRow(context.Background(), `
			SELECT (SELECT read_outbox_max_seq FROM chat_members WHERE chat_id = $1 AND user_id = $2),
				(SELECT seq FROM messages WHERE chat_id = $1 AND text = 'chào Lan')`, chatID, e.owner).Scan(&pos, &seqOfFirst); err != nil {
			t.Fatal(err)
		}
		return pos, seqOfFirst
	}
	// Somebody in the group read up to message 3 (the app does not say who).
	e.fake.Push(bridge.Event{Read: &bridge.Read{Conversation: "g1", MaxID: "3"}})
	e.eventually(func() bool { pos, first := outbox(); return pos == first && pos > 0 },
		func() string {
			pos, first := outbox()
			return fmt.Sprintf("outbox = %d, first message = %d", pos, first)
		})
}

func TestMessageReadersOfASyncedGroupComeFromTheApp(t *testing.T) {
	e := newEnv(t)
	conv := e.group("g1")
	e.fake.AddHistory("g1", e.msg("1", lan, "chào cả nhóm", 0), e.msg("2", me, "chào Lan", 1), e.msg("3", me, "tin cũ", 2))
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"chào cả nhóm", "chào Lan", "tin cũ"})
	e.chat.SetImportedReaders(e.engine())
	seqOf := func(text string) int64 {
		var seq int64
		if err := e.st.Pool().QueryRow(context.Background(), `SELECT seq FROM messages WHERE chat_id = $1 AND text = $2`, chatID, text).Scan(&seq); err != nil {
			t.Fatal(err)
		}
		return seq
	}
	ctx := context.Background()
	at := time.Now().Add(-time.Hour).Truncate(time.Second)
	// Minh never wrote in the group: Chat learns him from the answer.
	e.fake.SetReaders("g1", "2", bridge.MessageReader{Participant: lan, At: at}, bridge.MessageReader{Participant: minh, At: at.Add(time.Minute)},
		bridge.MessageReader{Participant: me, At: at})

	got, err := e.chat.GetMessageReaders(ctx, e.owner, chatID, seqOf("chào Lan"))
	if err != nil {
		t.Fatal(err)
	}
	names := map[int64]string{}
	for _, u := range got.GetUsers() {
		names[u.GetId()] = u.GetName()
	}
	var order []string
	for _, r := range got.GetReaders() {
		order = append(order, fmt.Sprintf("%s@%d", names[r.GetUserId()], r.GetReadAt()))
	}
	want := []string{fmt.Sprintf("Minh@%d", at.Add(time.Minute).Unix()), fmt.Sprintf("Lan@%d", at.Unix())}
	if fmt.Sprint(order) != fmt.Sprint(want) {
		t.Fatalf("readers = %v, want %v (newest first, the owner left out)", order, want)
	}

	// The app does not tell for this message: said, not an empty list.
	if _, err := e.chat.GetMessageReaders(ctx, e.owner, chatID, seqOf("tin cũ")); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("untold message: err = %v, want failed_precondition", err)
	}
}
