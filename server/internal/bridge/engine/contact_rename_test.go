package engine_test

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"app.local/server/internal/bridge"
	"app.local/server/internal/bridge/engine"
	"app.local/server/internal/chat"
)

// renameReady is a chat g1 of the app that only receives, with Lan in it, and Lan's Chat user.
func (e *env) renameReady() int64 {
	e.t.Helper()
	conv := e.group("g1")
	e.fake.AddHistory("g1", e.msg("m1", lan, "tin 1", 1))
	_, chatID := e.enableWith(conv)
	e.waitTexts(chatID, []string{"tin 1"})
	var lanID int64
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT user_id FROM external_users WHERE account_id = $1 AND external_user_id = $2`,
		e.account, lan.ID).Scan(&lanID); err != nil {
		e.t.Fatal(err)
	}
	return lanID
}

func (e *env) queueContactRename(userID int64, name string) {
	e.t.Helper()
	ctx := context.Background()
	if err := pgx.BeginFunc(ctx, e.st.Pool(), func(tx pgx.Tx) error {
		return chat.QueueContactRename(ctx, tx, e.owner, userID, name)
	}); err != nil {
		e.t.Fatal(err)
	}
}

func (e *env) userName(id int64) string {
	e.t.Helper()
	var name string
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT name FROM users WHERE id = $1`, id).Scan(&name); err != nil {
		e.t.Fatal(err)
	}
	return name
}

func (e *env) renameRow() (status, lastError string) {
	e.t.Helper()
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT status, last_error FROM external_outbox WHERE op = 'contact_rename'`).
		Scan(&status, &lastError); err != nil {
		e.t.Fatal(err)
	}
	return status, lastError
}

func TestANameTheOwnerGivesAPersonGoesToTheirContactListAndChat(t *testing.T) {
	e := newEnv(t)
	lanID := e.renameReady()
	// The chat that carries the row only receives: naming a contact is not about it.
	e.queueContactRename(lanID, "Chị Lan kế toán")
	e.eventually(func() bool { return slices.Contains(e.fake.ContactNames(), "u-lan:Chị Lan kế toán") },
		func() string { return "the app was not told the name" })
	e.eventually(func() bool { return e.userName(lanID) == "Chị Lan kế toán" },
		func() string { return "Chat still calls the person " + e.userName(lanID) })
	e.eventually(func() bool { s, _ := e.renameRow(); return s == "sent" }, func() string { s, _ := e.renameRow(); return "row " + s })
	// The name the person has already queues nothing.
	e.queueContactRename(lanID, "Chị Lan kế toán")
	if n := len(e.fake.ContactNames()); n != 1 {
		t.Fatalf("%d names sent, want 1", n)
	}
}

func TestAPersonTheAppRefusesKeepsTheirNameAndTheRowFails(t *testing.T) {
	e := newEnv(t)
	lanID := e.renameReady()
	e.fake.Refuse(lan.ID)
	e.queueContactRename(lanID, "Chị Lan kế toán")
	e.eventually(func() bool { s, _ := e.renameRow(); return s == "failed" }, func() string { s, _ := e.renameRow(); return "row " + s })
	if got := e.userName(lanID); got != "Lan" {
		t.Fatalf("Chat renamed the person to %q although the app refused", got)
	}
}

func TestAnAppThatCannotNameContactsFailsTheRow(t *testing.T) {
	e := newEnv(t)
	e.adapter = bareApp{e.fake}
	lanID := e.renameReady()
	e.queueContactRename(lanID, "Chị Lan kế toán")
	e.eventually(func() bool { s, _ := e.renameRow(); return s == "failed" }, func() string { s, _ := e.renameRow(); return "row " + s })
	if _, reason := e.renameRow(); !strings.HasPrefix(reason, "contact_rename_unsupported") {
		t.Fatalf("reason %q", reason)
	}
	if len(e.fake.ContactNames()) != 0 || e.userName(lanID) != "Lan" {
		t.Fatal("the name went somewhere")
	}
}

// insertRename puts a contact name row of person on chat as it is, without the checks of
// QueueContactRename, and returns its id.
func (e *env) insertRename(chatID, person int64, conv, name, status string) int64 {
	e.t.Helper()
	var id int64
	if err := e.st.Pool().QueryRow(context.Background(), `
		INSERT INTO external_outbox (account_id, external_chat_id, chat_id, seq, op, feature, payload, status)
		VALUES ($1, $2, $3, $4, 'contact_rename', 'members', jsonb_build_object('user', $5::text, 'name', $6::text), $7) RETURNING id`,
		e.account, conv, chatID, person, lan.ID, name, status).Scan(&id); err != nil {
		e.t.Fatal(err)
	}
	return id
}

func TestTwoChatsNeverSendNamesOfOnePersonAtTheSameTime(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	lanID := e.renameReady()
	g2 := e.group("g2")
	e.fake.AddHistory("g2", bridge.Message{Conversation: "g2", ID: "n1", From: lan, Text: "tin g2", Date: e.at(2), Version: 1})
	eng := e.start()
	chat2, err := eng.EnableChat(ctx, e.account, g2, 100)
	if err != nil {
		t.Fatal(err)
	}
	e.waitTexts(chat2, []string{"tin g2"})
	e.stop()
	chat1 := e.chatOf("g1")
	first := e.insertRename(chat1, lanID, "g1", "Tên một", "pending")
	second := e.insertRename(chat2, lanID, "g2", "Tên hai", "pending")
	heads, err := e.engine().OutboxHeadIDs(ctx, e.account)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(heads, first) || slices.Contains(heads, second) {
		t.Fatalf("heads %v; want only the older name of the person (%d), not %d", heads, first, second)
	}
}

func TestRetryingAMessageDoesNotRetryAContactNameOfTheSameNumber(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	lanID := e.renameReady()
	chatID := e.chatOf("g1")
	if _, err := e.st.Pool().Exec(ctx, `UPDATE external_chats SET direction = 'both' WHERE chat_id = $1`, chatID); err != nil {
		t.Fatal(err)
	}
	e.stop()
	id := e.insertRename(chatID, lanID, "g1", "Chị Lan kế toán", "failed")
	if err := e.engine().RetryMessage(ctx, e.owner, chatID, lanID); !errors.Is(err, engine.ErrNotFound) {
		t.Fatalf("retry = %v, want ErrNotFound", err)
	}
	var status string
	if err := e.st.Pool().QueryRow(ctx, `SELECT status FROM external_outbox WHERE id = $1`, id).Scan(&status); err != nil || status != "failed" {
		t.Fatalf("contact name row is %q (%v), want failed", status, err)
	}
}

// renameRows lists the status and name of every contact name row of person, oldest first.
func (e *env) renameRows(person int64) []string {
	e.t.Helper()
	rows, err := e.st.Pool().Query(context.Background(), `
		SELECT status || ':' || (payload->>'name') FROM external_outbox WHERE op = 'contact_rename' AND seq = $1 ORDER BY id`, person)
	if err != nil {
		e.t.Fatal(err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		e.t.Fatal(err)
	}
	return out
}

func TestNamingAPersonBackTakesBackTheNameNotSentAndAFailedNameIsNotQueuedAgain(t *testing.T) {
	e := newEnv(t)
	lanID := e.renameReady()
	chatID := e.chatOf("g1")
	e.stop()
	// Back to the name the person has: the waiting name is taken back, nothing replaces it.
	e.queueContactRename(lanID, "Chị Lan kế toán")
	e.queueContactRename(lanID, "Lan")
	if got := e.renameRows(lanID); !slices.Equal(got, []string{"cancelled:Chị Lan kế toán"}) {
		t.Fatalf("rows %v, want the name taken back", got)
	}
	// The same name failing already waits for the owner's retry; another name replaces it.
	if _, err := e.st.Pool().Exec(context.Background(), `DELETE FROM external_outbox WHERE op = 'contact_rename'`); err != nil {
		t.Fatal(err)
	}
	e.insertRename(chatID, lanID, "g1", "Chị Lan kế toán", "failed")
	e.queueContactRename(lanID, "Chị Lan kế toán")
	if got := e.renameRows(lanID); !slices.Equal(got, []string{"failed:Chị Lan kế toán"}) {
		t.Fatalf("rows %v, want the failed name left as it is", got)
	}
	e.queueContactRename(lanID, "Chị Lan")
	if got := e.renameRows(lanID); !slices.Equal(got, []string{"pending:Chị Lan"}) {
		t.Fatalf("rows %v, want the new name in place of the failed one", got)
	}
}

func TestTheNameAPersonHasIsQueuedBehindAnotherNameInFlight(t *testing.T) {
	e := newEnv(t)
	lanID := e.renameReady()
	chatID := e.chatOf("g1")
	e.stop()
	e.insertRename(chatID, lanID, "g1", "Chị Lan kế toán", "sending")
	e.queueContactRename(lanID, "Lan")
	if got := e.renameRows(lanID); !slices.Equal(got, []string{"pending:Lan"}) {
		t.Fatalf("rows %v, want the name the person has queued again", got)
	}
}

func TestAnAccountWithNoSyncedChatCannotCarryAName(t *testing.T) {
	e := newEnv(t)
	lanID := e.renameReady()
	e.stop()
	if err := e.chat.DeleteImportedChat(context.Background(), e.owner, e.chatOf("g1")); err != nil {
		t.Fatal(err)
	}
	err := pgx.BeginFunc(context.Background(), e.st.Pool(), func(tx pgx.Tx) error {
		return chat.QueueContactRename(context.Background(), tx, e.owner, lanID, "Chị Lan kế toán")
	})
	if !errors.Is(err, chat.ErrNoCarrierChat) {
		t.Fatalf("queue = %v, want ErrNoCarrierChat", err)
	}
}

func TestDeletingTheChatANameRidesOnMovesTheNameToAnotherChat(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	lanID := e.renameReady()
	g2 := e.group("g2")
	e.fake.AddHistory("g2", bridge.Message{Conversation: "g2", ID: "n1", From: lan, Text: "tin g2", Date: e.at(2), Version: 1})
	eng := e.start()
	chat2, err := eng.EnableChat(ctx, e.account, g2, 100)
	if err != nil {
		t.Fatal(err)
	}
	e.waitTexts(chat2, []string{"tin g2"})
	e.stop()
	chat1 := e.chatOf("g1")
	e.insertRename(chat1, lanID, "g1", "Chị Lan kế toán", "failed")
	if err := e.chat.DeleteImportedChat(ctx, e.owner, chat1); err != nil {
		t.Fatal(err)
	}
	var on int64
	var status string
	if err := e.st.Pool().QueryRow(ctx, `SELECT chat_id, status FROM external_outbox WHERE op = 'contact_rename' AND seq = $1`, lanID).
		Scan(&on, &status); err != nil {
		t.Fatal(err)
	}
	if on != chat2 || status != "failed" {
		t.Fatalf("name on chat %d (%s), want moved to %d and still failed", on, status, chat2)
	}
}
