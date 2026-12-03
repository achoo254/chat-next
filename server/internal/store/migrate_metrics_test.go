package store_test

import (
	"context"
	"testing"

	"app.local/server/internal/store/testdb"
	"app.local/server/migrations"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
)

// The metric boards migrations go down and up again cleanly while no board
// exists, and refuse to go down (dropping nothing) while data exists: any
// board for the schema, a chat source for the chat source columns.
func TestMetricsMigration(t *testing.T) {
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
	tables := func() int {
		t.Helper()
		var n int
		if err := db.QueryRowContext(ctx, `
			SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = 'metrics' AND c.relkind = 'r'`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	const all = 11
	if n := tables(); n != all {
		t.Fatalf("migrated: %d tables", n)
	}
	if _, err := provider.DownTo(ctx, 104); err != nil {
		t.Fatalf("down: %v", err)
	}
	var schema bool
	if err := db.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'metrics')`).Scan(&schema); err != nil || schema {
		t.Fatalf("schema after down: %v %v", schema, err)
	}
	if _, err := provider.UpTo(ctx, 106); err != nil {
		t.Fatalf("up: %v", err)
	}
	if n := tables(); n != all {
		t.Fatalf("after up: %d tables", n)
	}

	if _, err := db.ExecContext(ctx, `
		INSERT INTO tenants (id, domain, display_name) VALUES ('t1', 'a.test', 't');
		INSERT INTO users (id, tenant_id, idp_sub, username, name) VALUES (1, 't1', 'sub1', 'owner', 'Owner');
		INSERT INTO metrics.boards (owner_id, name) VALUES (1, 'Revenue')`); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(ctx, 104); err == nil {
		t.Fatal("went down with a board")
	}
	var boards int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM metrics.boards`).Scan(&boards); err != nil || boards != 1 {
		t.Fatalf("boards after the refused down: %d %v", boards, err)
	}

	if _, err := provider.UpTo(ctx, 106); err != nil {
		t.Fatalf("up again: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
		INSERT INTO metrics.sources (board_id, kind, name, chat_id) SELECT id, 'chat', 'Reports', 42 FROM metrics.boards`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO metrics.sources (board_id, kind, name) SELECT id, 'chat', 'No chat' FROM metrics.boards`); err == nil {
		t.Fatal("a chat source without a chat")
	}
	if _, err := provider.DownTo(ctx, 105); err == nil {
		t.Fatal("went down with a chat source")
	}
	var chatID int64
	if err := db.QueryRowContext(ctx, `SELECT chat_id FROM metrics.sources`).Scan(&chatID); err != nil || chatID != 42 {
		t.Fatalf("chat source after the refused down: %d %v", chatID, err)
	}
}
