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

// The cap warnings migration goes down and up again cleanly, and erasing an
// account removes its warnings.
func TestReplyCapWarningsMigration(t *testing.T) {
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
	beforeReplyAnalysisDrop(ctx, t, provider)
	present := func() bool {
		t.Helper()
		var tables, triggers int
		if err := db.QueryRowContext(ctx, `
			SELECT (SELECT count(*) FROM pg_class WHERE relkind = 'r' AND relname = 'reply_cap_warnings'),
				(SELECT count(*) FROM pg_trigger WHERE tgname = 'users_erased_reply_cap_warnings')`).Scan(&tables, &triggers); err != nil {
			t.Fatal(err)
		}
		if tables != triggers {
			t.Fatalf("partial state: %d tables, %d triggers", tables, triggers)
		}
		return tables == 1
	}
	if !present() {
		t.Fatal("not migrated")
	}
	if _, err := provider.DownTo(ctx, 88); err != nil {
		t.Fatalf("down: %v", err)
	}
	if present() {
		t.Fatal("still there after down")
	}
	if _, err := provider.UpTo(ctx, 89); err != nil {
		t.Fatalf("up: %v", err)
	}
	if !present() {
		t.Fatal("missing after up")
	}

	st, err := store.Open(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	if err := st.EnsureTenant(ctx, tenant, "example.test", "example.test"); err != nil {
		t.Fatal(err)
	}
	u, err := st.UpsertIdPUser(ctx, tenant, store.IdPProfile{Sub: "acc_1", PreferredUsername: "lan"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO reply_cap_warnings (owner_id, day, cap, percent) VALUES ($1, '2026-11-29', 'daily', 80)`, u.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `UPDATE users SET deleted_at = now() WHERE id = $1`, u.ID); err != nil {
		t.Fatal(err)
	}
	var left int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM reply_cap_warnings`).Scan(&left); err != nil || left != 0 {
		t.Fatalf("warnings after erasure = %d, %v", left, err)
	}
}
