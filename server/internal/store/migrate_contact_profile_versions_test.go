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

// The profile versions and the run contexts go down and up again, without
// rewriting the profiles: a transaction that took its snapshot before still
// reads them all. (What the triggers do is tested in package replyassist.)
func TestContactProfileVersionsMigration(t *testing.T) {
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
	// Two columns of the profiles, one of the runs, the table, three triggers, three
	// functions and two sequences.
	expect := func(when string, want int) {
		t.Helper()
		var n int
		if err := db.QueryRowContext(ctx, `
			SELECT (SELECT count(*) FROM information_schema.columns WHERE (table_name, column_name) IN
					(('contact_profiles', 'revision'), ('contact_profiles', 'incarnation'), ('reply_analysis_runs', 'has_context')))
				+ (SELECT count(*) FROM pg_class WHERE relname IN
					('reply_run_contexts', 'contact_profiles_revision_seq', 'contact_profiles_incarnation_seq'))
				+ (SELECT count(*) FROM pg_trigger WHERE tgname IN
					('contact_profiles_version', 'reply_analysis_runs_finished', 'reply_analysis_runs_expire_contexts'))
				+ (SELECT count(*) FROM pg_proc WHERE proname IN
					('contact_profile_version', 'reply_run_finished', 'reply_run_contexts_expire'))`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != want {
			t.Fatalf("%s: %d objects, want %d", when, n, want)
		}
	}
	expect("migrated", 12)
	if _, err := provider.DownTo(ctx, 92); err != nil {
		t.Fatalf("down: %v", err)
	}
	expect("after down", 0)

	if _, err := db.ExecContext(ctx, `
		INSERT INTO tenants (id, domain, display_name) VALUES ('t1', 'a.test', 't');
		INSERT INTO users (id, tenant_id, idp_sub, username, name) SELECT g, 't1', 'sub' || g, 'user' || g, 'u' FROM generate_series(1, 20) g;
		INSERT INTO contact_profiles (owner_id, user_id, app, role)
			SELECT (SELECT min(id) FROM users), id, 'telegram', 'colleague' FROM users`); err != nil {
		t.Fatal(err)
	}
	file := func() (n uint32) {
		t.Helper()
		if err := db.QueryRowContext(ctx, `SELECT pg_relation_filenode('contact_profiles')`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	before := file()
	reader, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = reader.Close(ctx) }()
	tx, err := reader.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SELECT count(*) FROM chats`); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 95); err != nil {
		t.Fatalf("up: %v", err)
	}
	expect("up again", 12)
	var seen int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM contact_profiles`).Scan(&seen); err != nil || seen != 20 || file() != before {
		t.Fatalf("a reader begun before sees %d of 20 profiles, %v; rewritten: %v", seen, err, file() != before)
	}
	var old, revision, incarnation int64
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM contact_profiles WHERE revision = 1 AND incarnation = 1`).Scan(&old); err != nil || old != 20 {
		t.Fatalf("%d of 20 profiles at 1, %v", old, err)
	}
	if err := db.QueryRowContext(ctx, `
		UPDATE contact_profiles SET notes = 'x' WHERE user_id = (SELECT min(id) FROM users) RETURNING revision, incarnation`).
		Scan(&revision, &incarnation); err != nil || revision < 2 || incarnation != 1 {
		t.Fatalf("after a write: %d, %d, %v", revision, incarnation, err)
	}
}
