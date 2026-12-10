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

// dropReplyAnalysis is the migration that drops the reply analysis tables.
const dropReplyAnalysis = 117

// beforeReplyAnalysisDrop takes the database back to before
// dropReplyAnalysis, for the tests of the migrations that made those tables.
func beforeReplyAnalysisDrop(ctx context.Context, t *testing.T, provider *goose.Provider) {
	t.Helper()
	if _, err := provider.DownTo(ctx, dropReplyAnalysis-1); err != nil {
		t.Fatalf("down to before the reply analysis drop: %v", err)
	}
}

// The reply analysis tables, triggers and columns go, the profiles and the
// chats' instructions stay, and going down brings the dropped ones back.
func TestDropReplyAnalysisMigration(t *testing.T) {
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
	// Seven tables, two triggers (hidden chat, cap warnings), three functions and seven columns.
	dropped := func() int {
		t.Helper()
		var n int
		if err := db.QueryRowContext(ctx, `
			SELECT (SELECT count(*) FROM pg_class WHERE relkind = 'r' AND relname IN ('chat_reply_analyses', 'reply_analysis_runs',
					'reply_run_contexts', 'contact_open_items', 'contact_role_suggestions', 'reply_draft_outcomes', 'reply_cap_warnings'))
				+ (SELECT count(*) FROM pg_trigger WHERE tgname IN ('chat_members_reply_assistant_hidden', 'users_erased_reply_cap_warnings'))
				+ (SELECT count(*) FROM pg_proc WHERE proname IN ('reply_run_contexts_expire', 'reply_run_finished', 'reply_cap_warnings_user_erased'))
				+ (SELECT count(*) FROM information_schema.columns WHERE
					table_name = 'advisor_profiles' AND column_name IN ('reply_daily_cap', 'reply_opus_cap', 'reply_auto_private', 'reply_auto_group', 'reply_model')
					OR table_name = 'chat_ai_settings' AND column_name IN ('reply_trigger', 'reply_model'))`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	kept := func() int {
		t.Helper()
		var n int
		if err := db.QueryRowContext(ctx, `
			SELECT (SELECT count(*) FROM pg_class WHERE relkind = 'r' AND relname IN ('contact_profiles', 'chat_ai_settings'))
				+ (SELECT count(*) FROM pg_trigger WHERE tgname IN ('chat_members_reply_assistant_removed', 'users_erased_reply_assistant'))`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if got := dropped(); got != 0 {
		t.Fatalf("migrated: %d dropped objects left", got)
	}
	if got := kept(); got != 4 {
		t.Fatalf("migrated: %d kept objects, want 4", got)
	}
	beforeReplyAnalysisDrop(ctx, t, provider)
	if got := dropped(); got != 19 {
		t.Fatalf("after down: %d objects, want 19", got)
	}
	if _, err := provider.UpTo(ctx, dropReplyAnalysis); err != nil {
		t.Fatalf("up: %v", err)
	}
	if got, kept := dropped(), kept(); got != 0 || kept != 4 {
		t.Fatalf("up again: %d dropped objects left, %d kept", got, kept)
	}
}
