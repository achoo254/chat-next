package engine_test

import (
	"context"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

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
