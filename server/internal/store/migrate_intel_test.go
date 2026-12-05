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

// The security news migration goes down and up again cleanly while no item
// exists, refuses to go down (dropping nothing) while one does, and its
// checks hold: an unverified item is never hot, one key per owner.
func TestIntelMigration(t *testing.T) {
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
	schema := func() bool {
		t.Helper()
		var ok bool
		if err := db.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'intel')`).Scan(&ok); err != nil {
			t.Fatal(err)
		}
		return ok
	}
	if !schema() {
		t.Fatal("schema intel missing after migrating")
	}
	if _, err := provider.DownTo(ctx, 112); err != nil {
		t.Fatalf("down: %v", err)
	}
	if schema() {
		t.Fatal("schema intel left after going down")
	}
	if _, err := provider.UpTo(ctx, 113); err != nil {
		t.Fatalf("up: %v", err)
	}

	if _, err := db.ExecContext(ctx, `
		INSERT INTO tenants (id, domain, display_name) VALUES ('t1', 'a.test', 't');
		INSERT INTO users (id, tenant_id, idp_sub, username, name) VALUES (1, 't1', 'sub1', 'owner', 'Owner');
		INSERT INTO intel.items (owner_id, item_key, category, band, trust, score, text_sealed, first_seen_at, last_seen_at)
		VALUES (1, 'key-00000001', 'own', 'hot', 'sourced', 95, '\x01', now(), now())`); err != nil {
		t.Fatal(err)
	}
	for name, sql := range map[string]string{
		"unverified hot": `INSERT INTO intel.items (owner_id, item_key, category, band, trust, score, text_sealed, first_seen_at, last_seen_at)
			VALUES (1, 'key-00000002', 'own', 'hot', 'unverified', 95, '\x01', now(), now())`,
		"same key": `INSERT INTO intel.items (owner_id, item_key, category, band, trust, score, text_sealed, first_seen_at, last_seen_at)
			VALUES (1, 'key-00000001', 'trend', 'digest', 'sourced', 70, '\x01', now(), now())`,
		"score over 100": `INSERT INTO intel.items (owner_id, item_key, category, band, trust, score, text_sealed, first_seen_at, last_seen_at)
			VALUES (1, 'key-00000003', 'trend', 'digest', 'sourced', 101, '\x01', now(), now())`,
		"too many cves": `INSERT INTO intel.items (owner_id, item_key, category, band, trust, score, text_sealed, cves, first_seen_at, last_seen_at)
			VALUES (1, 'key-00000004', 'trend', 'digest', 'sourced', 70, '\x01', array_fill('x'::text, ARRAY[11]), now(), now())`,
	} {
		if _, err := db.ExecContext(ctx, sql); err == nil {
			t.Fatalf("%s accepted", name)
		}
	}
	if _, err := provider.DownTo(ctx, 112); err == nil {
		t.Fatal("went down with an item")
	}
	var n int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM intel.items`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("items after the refused down: %d %v", n, err)
	}
}
