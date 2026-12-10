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

// The reply assistant migrations go down and up again cleanly: down drops
// the tables, columns, triggers and outbox kinds; up brings them back with a
// validated outbox check.
func TestReplyAssistantMigrations(t *testing.T) {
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

	type state struct {
		tables, caps, credentials, triggers, outboxValid, outboxHasKinds bool
	}
	read := func() state {
		t.Helper()
		var s state
		var tables, triggers int
		var check sql.NullString
		if err := db.QueryRowContext(ctx, `
			SELECT
				(SELECT count(*) FROM pg_class WHERE relkind = 'r' AND relname IN ('contact_profiles', 'contact_open_items',
					'chat_reply_analyses', 'reply_draft_outcomes', 'reply_analysis_runs', 'contact_role_suggestions')),
				EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'advisor_profiles' AND column_name = 'reply_daily_cap'),
				EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'machines' AND column_name = 'work_credentials'),
				(SELECT count(*) FROM pg_trigger WHERE tgname IN ('chat_members_reply_assistant_hidden',
					'chat_members_reply_assistant_removed', 'users_erased_reply_assistant')),
				coalesce((SELECT convalidated FROM pg_constraint WHERE conname = 'outbox_kind_check' AND conrelid = 'outbox'::regclass), false),
				(SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'outbox_kind_check' AND conrelid = 'outbox'::regclass)`,
		).Scan(&tables, &s.caps, &s.credentials, &triggers, &s.outboxValid, &check); err != nil {
			t.Fatal(err)
		}
		s.tables, s.triggers = tables == 6, triggers == 3
		s.outboxHasKinds = strings.Contains(check.String, "chat_analysis") && strings.Contains(check.String, "contact_profile")
		if tables != 0 && tables != 6 || triggers != 0 && triggers != 3 {
			t.Fatalf("partial state: %d tables, %d triggers", tables, triggers)
		}
		return s
	}

	up := state{tables: true, caps: true, credentials: true, triggers: true, outboxValid: true, outboxHasKinds: true}
	if got := read(); got != up {
		t.Fatalf("migrated = %+v", got)
	}
	if _, err := provider.DownTo(ctx, 86); err != nil {
		t.Fatalf("down: %v", err)
	}
	if got := read(); got != (state{outboxValid: true}) {
		t.Fatalf("after down = %+v", got)
	}
	if _, err := provider.UpTo(ctx, 88); err != nil {
		t.Fatalf("up: %v", err)
	}
	if got := read(); got != up {
		t.Fatalf("after up = %+v", got)
	}
}
