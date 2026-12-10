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

// The chat AI settings migration goes down and up again cleanly (what its
// triggers remove is tested in package replyassist).
func TestChatAiSettingsMigration(t *testing.T) {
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
	beforeReplyAnalysisDrop(ctx, t, provider)
	// The table, its three triggers, their two functions and the three columns.
	expect := func(when string, want int) {
		t.Helper()
		var n int
		if err := db.QueryRowContext(ctx, `
			SELECT (SELECT count(*) FROM pg_class WHERE relkind = 'r' AND relname = 'chat_ai_settings')
				+ (SELECT count(*) FROM pg_trigger WHERE tgname IN ('chat_members_ai_settings_left', 'chat_members_ai_settings_removed', 'users_erased_chat_ai_settings'))
				+ (SELECT count(*) FROM pg_proc WHERE proname IN ('chat_ai_settings_member_gone', 'chat_ai_settings_user_erased'))
				+ (SELECT count(*) FROM information_schema.columns WHERE table_name = 'advisor_profiles'
					AND column_name IN ('reply_auto_private', 'reply_auto_group', 'reply_model'))`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != want {
			t.Fatalf("%s: %d objects, want %d", when, n, want)
		}
	}
	expect("migrated", 9)
	if _, err := provider.DownTo(ctx, 90); err != nil {
		t.Fatalf("down: %v", err)
	}
	expect("after down", 0)
	if _, err := provider.UpTo(ctx, 91); err != nil {
		t.Fatalf("up: %v", err)
	}
	expect("after up", 9)
}
