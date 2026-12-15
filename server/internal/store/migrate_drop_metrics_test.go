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

// dropMetrics is the migration that drops schema metrics.
const dropMetrics = 119

// Schema metrics and its reader's outbox cursor go; going down gives the
// schema back empty, as the migrations that made it left it, and going up
// again drops it again.
func TestDropMetricsMigration(t *testing.T) {
	ctx := context.Background()
	cfg, err := pgx.ParseConfig(testdb.New(t))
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
		if err := db.QueryRowContext(ctx, `SELECT count(*) FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
			WHERE s.nspname = 'metrics' AND c.relkind = 'r'`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if got := tables(); got != 0 {
		t.Fatalf("migrated: %d tables in schema metrics", got)
	}

	if _, err := provider.DownTo(ctx, dropMetrics-1); err != nil {
		t.Fatalf("down: %v", err)
	}
	// The 17 tables of 0105 to 0112 less the four 0115 dropped.
	if got := tables(); got != 13 {
		t.Fatalf("after down: %d tables in schema metrics, want 13", got)
	}
	var kinds string
	if err := db.QueryRowContext(ctx, `SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'sources_kind_check'
		AND connamespace = 'metrics'::regnamespace`).Scan(&kinds); err != nil {
		t.Fatal(err)
	}
	if kinds != "CHECK ((kind = 'chat'::text))" {
		t.Fatalf("after down: sources kinds %s, want chat only", kinds)
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO outbox_cursors (consumer, last_id) VALUES ('metrics', 0)`); err != nil {
		t.Fatal(err)
	}

	if _, err := provider.UpTo(ctx, dropMetrics); err != nil {
		t.Fatalf("up again: %v", err)
	}
	var cursors int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM outbox_cursors WHERE consumer = 'metrics'`).Scan(&cursors); err != nil {
		t.Fatal(err)
	}
	if got := tables(); got != 0 || cursors != 0 {
		t.Fatalf("up again: %d tables, %d cursors", got, cursors)
	}
}
