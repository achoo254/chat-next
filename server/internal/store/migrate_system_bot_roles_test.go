package store_test

import (
	"context"
	"testing"

	"app.local/server/internal/store"
	"app.local/server/internal/store/testdb"
	"app.local/server/migrations"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
)

// The system bot roles migration: the assistant of a tenant migrated from
// one system bot per tenant gets the role assistant, a second system bot of
// another role lives beside it, a role is unique per tenant and required of
// a system bot, and going down is refused while the second bot exists.
func TestSystemBotRolesMigration(t *testing.T) {
	ctx := context.Background()
	url := testdb.New(t)
	cfg, err := pgx.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	db := stdlib.OpenDB(*cfg)
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.FS, goose.WithDisableGlobalRegistry(true))
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	if err := st.EnsureTenant(ctx, tenant, "example.test", "example.test"); err != nil {
		t.Fatal(err)
	}
	systemBot := func(id int64, username string) {
		t.Helper()
		if _, err := db.ExecContext(ctx, `INSERT INTO users (id, tenant_id, username, name, is_bot) VALUES ($1, $2, $3, $3, true)`,
			id, tenant, username); err != nil {
			t.Fatal(err)
		}
	}

	// Before: one system bot per tenant, no role.
	if _, err := provider.DownTo(ctx, 112); err != nil {
		t.Fatalf("down: %v", err)
	}
	systemBot(9001, "helper_bot")
	if _, err := db.ExecContext(ctx, `INSERT INTO bots (user_id, tenant_id, owner_id, is_system) VALUES (9001, $1, 9001, true)`, tenant); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 113); err != nil {
		t.Fatalf("up: %v", err)
	}
	var role string
	if err := db.QueryRowContext(ctx, `SELECT system_role FROM bots WHERE user_id = 9001`).Scan(&role); err != nil || role != "assistant" {
		t.Fatalf("assistant role = %q, %v", role, err)
	}

	systemBot(9002, "news_bot")
	if _, err := db.ExecContext(ctx, `INSERT INTO bots (user_id, tenant_id, owner_id, is_system, system_role) VALUES (9002, $1, 9002, true, 'intel')`,
		tenant); err != nil {
		t.Fatalf("second system bot: %v", err)
	}
	systemBot(9003, "third_bot")
	for _, bad := range []string{
		`INSERT INTO bots (user_id, tenant_id, owner_id, is_system, system_role) VALUES (9003, $1, 9003, true, 'intel')`,
		`INSERT INTO bots (user_id, tenant_id, owner_id, is_system) VALUES (9003, $1, 9003, true)`,
		`INSERT INTO bots (user_id, tenant_id, owner_id, is_system, system_role) VALUES (9003, $1, 9003, false, 'other')`,
	} {
		if _, err := db.ExecContext(ctx, bad, tenant); err == nil {
			t.Fatalf("accepted: %s", bad)
		}
	}
	// A plain bot still needs no role.
	if _, err := db.ExecContext(ctx, `INSERT INTO bots (user_id, tenant_id, owner_id) VALUES (9003, $1, 9001)`, tenant); err != nil {
		t.Fatalf("plain bot: %v", err)
	}

	if _, err := provider.DownTo(ctx, 112); err == nil {
		t.Fatal("went down with a second system bot")
	}
	if _, err := db.ExecContext(ctx, `DELETE FROM bots WHERE user_id = 9002`); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(ctx, 112); err != nil {
		t.Fatalf("down: %v", err)
	}
	if _, err := provider.UpTo(ctx, 113); err != nil {
		t.Fatalf("up again: %v", err)
	}
}
