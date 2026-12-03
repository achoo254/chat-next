package engine_test

import (
	"context"
	"testing"

	"app.local/server/internal/bridge"
	"app.local/server/internal/store"
)

func TestAccountsTellTheOwnerWhichAccountOfTheAppEachIs(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	eng := e.start()
	label := func(owner int64) string {
		t.Helper()
		accounts, err := eng.Accounts(ctx, owner)
		if err != nil || len(accounts) != 1 {
			t.Fatalf("accounts of %d = %+v, %v; want one", owner, accounts, err)
		}
		return accounts[0].Label
	}
	if got := label(e.owner); got != "er-1" {
		t.Fatalf("label = %q; want the end of the account's id, er-1", got)
	}

	// Disconnected with its chats kept, then connected by another user: the account is
	// released, and the first owner's card still names the id it had.
	if err := eng.Disconnect(ctx, e.owner, e.account, false); err != nil {
		t.Fatal(err)
	}
	other, err := e.st.UpsertIdPUser(ctx, "primary", store.IdPProfile{Sub: "acc_other", PreferredUsername: "other", Name: "other"})
	if err != nil {
		t.Fatal(err)
	}
	start, err := eng.StartLogin(ctx, other.ID, "fake")
	if err != nil {
		t.Fatal(err)
	}
	step, err := eng.ContinueLogin(ctx, other.ID, start.LoginID, map[string]string{"phone": "+84911111111"})
	if err != nil {
		t.Fatal(err)
	}
	if step, err = eng.ContinueLogin(ctx, other.ID, step.LoginID, map[string]string{"code": "12345"}); err != nil || step.Kind != bridge.StepDone {
		t.Fatalf("login of the other user = %+v, %v", step, err)
	}
	var ref string
	if err := e.st.Pool().QueryRow(ctx, `SELECT external_ref FROM external_accounts WHERE id = $1`, e.account).Scan(&ref); err != nil || ref == "fake-user-1" {
		t.Fatalf("old account ref = %q, %v; want it released", ref, err)
	}
	if got := label(e.owner); got != "er-1" {
		t.Fatalf("released account label = %q; want er-1", got)
	}
	if got := label(other.ID); got != "er-1" {
		t.Fatalf("other user's account label = %q; want er-1", got)
	}
}
