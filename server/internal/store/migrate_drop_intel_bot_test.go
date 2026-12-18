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

// dropIntelBot is the migration that drops the tables of the news bot.
const dropIntelBot = 120

// The news bot's settings, digest days and check jobs go; going down gives
// the three tables back empty, and going up again drops them again.
func TestDropIntelBotMigration(t *testing.T) {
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
		if err := db.QueryRowContext(ctx, `SELECT count(*) FROM pg_tables WHERE schemaname = 'public'
			AND tablename IN ('intel_bot_settings', 'intel_bot_digests', 'intel_bot_triage_jobs')`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if got := tables(); got != 0 {
		t.Fatalf("migrated: %d news bot tables", got)
	}
	if _, err := provider.DownTo(ctx, dropIntelBot-1); err != nil {
		t.Fatalf("down: %v", err)
	}
	if got := tables(); got != 3 {
		t.Fatalf("after down: %d news bot tables, want 3", got)
	}
	if _, err := provider.UpTo(ctx, dropIntelBot); err != nil {
		t.Fatalf("up again: %v", err)
	}
	if got := tables(); got != 0 {
		t.Fatalf("up again: %d news bot tables", got)
	}
}
