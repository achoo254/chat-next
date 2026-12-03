package engine_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"app.local/server/internal/bridge"
	"app.local/server/internal/bridge/engine"
)

func TestAMessageKeyRecordedAgainForTheSameChatMessageChangesNothing(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	pool := e.st.Pool()
	if err := engine.RecordMessageKey(ctx, pool, e.account, "g1", "9", 42, 7); err != nil {
		t.Fatal(err)
	}
	if err := engine.RecordMessageKey(ctx, pool, e.account, "g1", "9", 42, 7); err != nil {
		t.Fatalf("the same key for the same Chat message again: %v, want no error", err)
	}
	for _, other := range []struct{ chat, seq int64 }{{42, 8}, {43, 7}} {
		err := engine.RecordMessageKey(ctx, pool, e.account, "g1", "9", other.chat, other.seq)
		if !engine.IsMessageKeyTaken(err) {
			t.Fatalf("the key for chat %d seq %d: %v, want the key reported taken", other.chat, other.seq, err)
		}
	}
	var chatID, seq int64
	if err := pool.QueryRow(ctx, `SELECT chat_id, seq FROM external_messages WHERE account_id = $1 AND external_chat_id = 'g1' AND external_msg_id = '9'`,
		e.account).Scan(&chatID, &seq); err != nil {
		t.Fatal(err)
	}
	if chatID != 42 || seq != 7 {
		t.Fatalf("the key now points at chat %d seq %d, want the first record (42, 7) kept", chatID, seq)
	}
}

// A second process that holds the account for a moment (a lease that ran out unnoticed) writes the
// same message: the one that records the key second must not leave its copy in Chat.
func TestAMessageAnotherProcessRecordedFirstIsNotCopiedIntoChat(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	conv := e.group("g1")
	e.fake.AddHistory("g1", e.msg("1", lan, "tin 1", 1), e.msg("2", lan, "tin 2", 2))
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"tin 1", "tin 2"})
	e.eventually(func() bool { return e.backfillDone(chatID) }, func() string { return "backfill never finished" })

	// The other process has written message 3 and not committed yet.
	other, err := e.st.Pool().Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = other.Rollback(ctx) }()
	if err := engine.RecordMessageKey(ctx, other, e.account, "g1", "3", chatID, 1_000_000); err != nil {
		t.Fatal(err)
	}
	e.fake.Push(bridge.Event{Message: ptr(e.msg("3", lan, "tin 3", 3))})
	// This engine has written its copy and waits on the key the other process holds.
	e.eventually(func() bool {
		var waiting int
		if err := e.st.Pool().QueryRow(ctx, `
			SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%INSERT INTO external_messages%'`).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		return waiting > 0
	}, func() string { return "the engine never waited on the key of message 3" })
	if err := other.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	e.fake.Push(bridge.Event{Message: ptr(e.msg("4", lan, "tin 4", 4))})
	e.waitTexts(chatID, []string{"tin 1", "tin 2", "tin 4"})
	time.Sleep(200 * time.Millisecond)
	if got := e.texts(chatID); fmt.Sprint(got) != fmt.Sprint([]string{"tin 1", "tin 2", "tin 4"}) {
		t.Fatalf("texts = %v, want no copy of message 3 the other process wrote", got)
	}
}

func TestAMessageAHistoryPageNamesTwiceIsImportedOnceAsItsNewestVersion(t *testing.T) {
	e := newEnv(t)
	conv := e.group("g1")
	edited := e.msg("1", lan, "tin 1 đã sửa", 1)
	edited.Version = 2
	e.fake.AddHistory("g1", e.msg("1", lan, "tin 1", 1), e.msg("2", lan, "tin 2", 2), edited)
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"tin 1 đã sửa", "tin 2"})
	e.eventually(func() bool { return e.backfillDone(chatID) }, func() string { return "backfill never finished" })
	if got := e.texts(chatID); len(got) != 2 {
		t.Fatalf("texts = %v, want each message once", got)
	}
}
