package engine_test

import (
	"context"
	"testing"
)

func TestAccountsTellTheOwnerWhichAccountOfTheAppEachIs(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	eng := e.start()
	accounts, err := eng.Accounts(ctx, e.owner)
	if err != nil || len(accounts) != 1 || accounts[0].Label != "er-1" {
		t.Fatalf("accounts = %+v, %v; want the end of the account's id, er-1", accounts, err)
	}

	// A disconnected account set aside for another user keeps the label of the id it had.
	if _, err := e.st.Pool().Exec(ctx, `UPDATE external_accounts SET status = 'stopped', external_ref = 'released:' || id || ':' || external_ref WHERE id = $1`, e.account); err != nil {
		t.Fatal(err)
	}
	accounts, err = eng.Accounts(ctx, e.owner)
	if err != nil || len(accounts) != 1 || accounts[0].Label != "er-1" {
		t.Fatalf("accounts = %+v, %v; want a released account still labelled er-1", accounts, err)
	}
}
