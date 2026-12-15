package kb

import (
	"context"
	"database/sql"
	"errors"
	"io/fs"
	"strings"
	"sync"
	"testing"
	"testing/fstest"

	"app.local/server/internal/store"
	"app.local/server/internal/store/testdb"
	"app.local/server/migrations"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
)

// kbTables is every table the knowledge base set creates (the version table
// aside).
var kbTables = []string{
	"ai_kit_machines", "ai_kit_plugins", "ai_kit_publish_lease", "ai_kit_versions", "ai_rules",
	"arch_items", "arch_joins", "arch_notes", "arch_settings", "arch_sources", "article_images", "chat_ai_snapshots", "chat_sources", "collections", "documents", "extractions", "files", "import_runs", "intel_items", "intel_reader", "intel_sources", "intel_sources_settled", "links", "log_mark",
	"memory_settings", "memory_sync_lease", "memory_sync_machines", "memory_undos", "operations", "pins", "reading_progress", "search_chunks", "search_parts", "search_state", "share_links",
	"suggest_words", "tags", "takedowns", "topic_art", "versions",
}

func openSQL(t *testing.T, url string) *sql.DB {
	t.Helper()
	cfg, err := pgx.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	db := stdlib.OpenDB(*cfg)
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func tablesIn(t *testing.T, db *sql.DB, schema string) []string {
	t.Helper()
	rows, err := db.Query(`SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename <> 'goose_db_version' ORDER BY tablename`, schema)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var out []string
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err != nil {
			t.Fatal(err)
		}
		out = append(out, n)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func chatProvider(t *testing.T, db *sql.DB, set fs.FS) *goose.Provider {
	t.Helper()
	p, err := goose.NewProvider(goose.DialectPostgres, db, set, goose.WithDisableGlobalRegistry(true))
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// previousRelease is the chat's migration set before the knowledge base
// schema and what came with it: what the binary before it embeds.
func previousRelease(t *testing.T) fs.FS {
	t.Helper()
	files, err := fs.Glob(migrations.FS, "*.sql")
	if err != nil {
		t.Fatal(err)
	}
	m := fstest.MapFS{}
	for _, name := range files {
		if name >= "0102_" {
			continue
		}
		b, err := fs.ReadFile(migrations.FS, name)
		if err != nil {
			t.Fatal(err)
		}
		m[name] = &fstest.MapFile{Data: b}
	}
	return m
}

func TestMigrateEmptyDatabase(t *testing.T) {
	ctx := context.Background()
	url := testdb.New(t)
	db := openSQL(t, url)
	// Three runs at once, as concurrent deploys would.
	var wg sync.WaitGroup
	for range 3 {
		wg.Go(func() {
			if err := Migrate(ctx, url, quiet()); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if got := strings.Join(tablesIn(t, db, "kb"), ","); got != strings.Join(kbTables, ",") {
		t.Fatalf("kb tables: %s", got)
	}
	var kbVersion int64
	if err := db.QueryRow(`SELECT max(version_id) FROM kb.goose_db_version WHERE is_applied`).Scan(&kbVersion); err != nil {
		t.Fatal(err)
	}
	if kbVersion != 25 {
		t.Fatalf("kb version %d", kbVersion)
	}
	var anchors int
	var state string
	if err := db.QueryRow(`SELECT count(*), max(switch_state) FROM public.kb_anchor`).Scan(&anchors, &state); err != nil || anchors != 1 || state != "" {
		t.Fatalf("anchor: %d %q %v", anchors, state, err)
	}
	// Nothing in public refers to schema kb.
	var fromPublic int
	if err := db.QueryRow(`
		SELECT count(*) FROM pg_constraint c
		JOIN pg_class src ON src.oid = c.conrelid JOIN pg_namespace sn ON sn.oid = src.relnamespace
		JOIN pg_class dst ON dst.oid = c.confrelid JOIN pg_namespace dn ON dn.oid = dst.relnamespace
		WHERE c.contype = 'f' AND sn.nspname = 'public' AND dn.nspname = 'kb'`).Scan(&fromPublic); err != nil || fromPublic != 0 {
		t.Fatalf("foreign keys from public to kb: %d %v", fromPublic, err)
	}
	var invalid int
	if err := db.QueryRow(`SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'kb' AND NOT i.indisvalid`).Scan(&invalid); err != nil || invalid != 0 {
		t.Fatalf("invalid indexes: %d %v", invalid, err)
	}
	// Running again applies nothing.
	if err := Migrate(ctx, url, quiet()); err != nil {
		t.Fatal(err)
	}
}

func TestMigrateNeedsSchema(t *testing.T) {
	ctx := context.Background()
	url := testdb.New(t)
	db := openSQL(t, url)
	if _, err := db.Exec(`DROP SCHEMA kb`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(ctx, url, quiet()); !errors.Is(err, errNoSchema) {
		t.Fatalf("got %v", err)
	}
}

// The version table lives in schema kb: a schema set aside and made again
// gets its tables again (with a version table in public, goose would see
// nothing to do and leave the new schema empty without an error).
func TestMigrateRebuiltSchema(t *testing.T) {
	ctx := context.Background()
	url := testdb.New(t)
	db := openSQL(t, url)
	if err := Migrate(ctx, url, quiet()); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`ALTER SCHEMA kb RENAME TO kb_void_1; CREATE SCHEMA kb`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(ctx, url, quiet()); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(tablesIn(t, db, "kb"), ","); got != strings.Join(kbTables, ",") {
		t.Fatalf("rebuilt kb tables: %s", got)
	}
}

// A database that already holds chat data takes the new migrations without
// losing any, and the previous binary still runs on the result.
func TestMigrateDatabaseWithDataAndPreviousBinary(t *testing.T) {
	ctx := context.Background()
	url := testdb.New(t)
	db := openSQL(t, url)
	full := chatProvider(t, db, migrations.FS)
	// Back to the release before the knowledge base schema.
	if _, err := full.DownTo(ctx, 101); err != nil {
		t.Fatal(err)
	}
	var schemas int
	if err := db.QueryRow(`SELECT count(*) FROM pg_namespace WHERE nspname = 'kb'`).Scan(&schemas); err != nil || schemas != 0 {
		t.Fatalf("schema kb after down: %d %v", schemas, err)
	}
	st, err := store.Open(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	if err := st.EnsureTenant(ctx, tenant, "hoandat.com", "hoandat.com"); err != nil {
		t.Fatal(err)
	}
	u, err := st.UpsertIdPUser(ctx, tenant, store.IdPProfile{Sub: "acc_before", PreferredUsername: "before", Name: "Trước"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := full.Up(ctx); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(ctx, url, quiet()); err != nil {
		t.Fatal(err)
	}
	got, err := st.UserByID(ctx, tenant, u.ID)
	if err != nil || got.Name != "Trước" {
		t.Fatalf("user after migrate: %+v %v", got, err)
	}

	// Knowledge base data, then the previous release's migrations and pool.
	f := &fixture{t: t, url: url, st: st, path: t.TempDir() + "/switch.json", clock: testClock, owner: u.ID, logDir: t.TempDir() + "/log"}
	f.svc = f.service()
	f.to(toChat...)
	d := f.doc(u.ID, "Kept", "x")
	results, err := chatProvider(t, db, previousRelease(t)).Up(ctx)
	if err != nil || len(results) != 0 {
		t.Fatalf("previous release migrate: %d %v", len(results), err)
	}
	old, err := store.Open(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if _, err := old.UserByID(ctx, tenant, u.ID); err != nil {
		t.Fatalf("previous release reads users: %v", err)
	}
	if _, err := f.svc.GetDocument(ctx, Viewer{u.ID}, d.ID); err != nil {
		t.Fatal(err)
	}

	// Going down never drops knowledge base data: 0102 refuses while the
	// schema has tables.
	if _, err := full.DownTo(ctx, 101); err == nil {
		t.Fatal("the chat migration dropped schema kb with its tables")
	}
}
