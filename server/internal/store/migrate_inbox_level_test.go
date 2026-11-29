package store_test

import (
	"context"
	"database/sql"
	"strings"
	"testing"

	"app.local/server/internal/store/testdb"
	"app.local/server/migrations"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
)

// The chat inbox migrations go down and up again cleanly: down drops the
// columns, the check, the index, the outbox kind and the switch; up brings
// them back with a valid index and validated checks.
func TestInboxLevelMigrations(t *testing.T) {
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

	type state struct {
		level, levelAt, levelCheckValid, index, indexValid, outboxValid, outboxHasKind, triage bool
	}
	read := func() state {
		t.Helper()
		var s state
		var check sql.NullString
		if err := db.QueryRowContext(ctx, `
			SELECT
				EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'chat_members' AND column_name = 'inbox_level'),
				EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'chat_members' AND column_name = 'inbox_level_at'),
				coalesce((SELECT convalidated FROM pg_constraint WHERE conname = 'chat_members_inbox_level_check'), false),
				EXISTS (SELECT 1 FROM pg_class WHERE relname = 'chat_members_inbox_level_idx'),
				coalesce((SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
					WHERE c.relname = 'chat_members_inbox_level_idx'), false),
				coalesce((SELECT convalidated FROM pg_constraint WHERE conname = 'outbox_kind_check' AND conrelid = 'outbox'::regclass), false),
				(SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'outbox_kind_check' AND conrelid = 'outbox'::regclass),
				EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'advisor_profiles' AND column_name = 'inbox_triage')`,
		).Scan(&s.level, &s.levelAt, &s.levelCheckValid, &s.index, &s.indexValid, &s.outboxValid, &check, &s.triage); err != nil {
			t.Fatal(err)
		}
		s.outboxHasKind = strings.Contains(check.String, "dialog_inbox_level")
		return s
	}

	up := state{level: true, levelAt: true, levelCheckValid: true, index: true, indexValid: true, outboxValid: true, outboxHasKind: true, triage: true}
	if got := read(); got != up {
		t.Fatalf("migrated = %+v", got)
	}
	if _, err := provider.DownTo(ctx, 80); err != nil {
		t.Fatalf("down: %v", err)
	}
	if got := read(); got != (state{outboxValid: true}) {
		t.Fatalf("after down = %+v", got)
	}
	if _, err := provider.UpTo(ctx, 83); err != nil {
		t.Fatalf("up: %v", err)
	}
	if got := read(); got != up {
		t.Fatalf("after up = %+v", got)
	}
}
