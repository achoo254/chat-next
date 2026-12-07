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
// board for the schema, a chat source for the chat source columns. Going to
// chat sources only deletes the other kinds with what hangs off them.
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
	// 11 tables up to 0106, 13 with conflicts and alerts (0107), 14 with
	// file versions (0108), 17 with webhook dead letters, notes and the
	// entry log (0109); 0112 adds columns and an index only; 0115 drops the
	// four tables of the file, webhook and manual sources again.
	const all, chatOnly = 17, 13
	if n := tables(); n != chatOnly {
		t.Fatalf("migrated: %d tables", n)
	}
	if _, err := provider.DownTo(ctx, 104); err != nil {
		t.Fatalf("down: %v", err)
	}
	var schema bool
	if err := db.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'metrics')`).Scan(&schema); err != nil || schema {
		t.Fatalf("schema after down: %v %v", schema, err)
	}
	if _, err := provider.UpTo(ctx, 112); err != nil {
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

	// An alert keeps 0107 from going down.
	if _, err := provider.UpTo(ctx, 107); err != nil {
		t.Fatalf("up to 107: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
		INSERT INTO metrics.alerts (board_id, kind, source_id) SELECT board_id, 'silence', id FROM metrics.sources WHERE chat_id = 42`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO metrics.alerts (board_id, kind) SELECT id, 'swing' FROM metrics.boards`); err == nil {
		t.Fatal("a swing alert without a metric")
	}
	if _, err := provider.DownTo(ctx, 106); err == nil {
		t.Fatal("went down with an alert")
	}
	if n := tables(); n != 13 {
		t.Fatalf("tables after the refused down: %d", n)
	}

	// A note keeps 0109 from going down, a file version 0108.
	if _, err := provider.UpTo(ctx, 109); err != nil {
		t.Fatalf("up to 109: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
		INSERT INTO metrics.notes (source_id, period_start, text, created_by) SELECT id, now(), 'A quiet week', 1 FROM metrics.sources;
		INSERT INTO metrics.entry_log (source_id, period_start, kind, note_id, by_user) SELECT source_id, period_start, 'note', id, 1 FROM metrics.notes`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO metrics.entry_log (source_id, period_start, kind, by_user) SELECT id, now(), 'value', 1 FROM metrics.sources`); err == nil {
		t.Fatal("a value entry without a value")
	}
	if _, err := provider.DownTo(ctx, 108); err == nil {
		t.Fatal("went down with a note")
	}
	if _, err := db.ExecContext(ctx, `
		DELETE FROM metrics.entry_log; DELETE FROM metrics.notes;
		INSERT INTO files (public_id, tenant_id, owner_id, kind, mime_type, size, file_name, file_hash, source_hash, object_key)
			VALUES ('fileversionfixture0001', 't1', 1, 'document', 'text/csv', 9, 'a.csv', repeat('a', 64), repeat('a', 64), 'k1');
		INSERT INTO metrics.file_versions (source_id, file_id, file_name, sha256, size)
			SELECT s.id, f.id, 'a.csv', repeat('a', 64), 9 FROM metrics.sources s, files f`); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(ctx, 107); err == nil {
		t.Fatal("went down with a file version")
	}
	if n := tables(); n != 14 {
		t.Fatalf("tables after the refused down to 107: %d", n)
	}
	if _, err := db.ExecContext(ctx, `DELETE FROM metrics.file_versions`); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(ctx, 107); err != nil {
		t.Fatalf("down to 107 once empty: %v", err)
	}
	if n := tables(); n != 13 {
		t.Fatalf("tables at 107: %d", n)
	}

	// A metric filling its days from a running total keeps 0110 from going
	// down; a metric cannot fill from itself.
	if _, err := provider.UpTo(ctx, 110); err != nil {
		t.Fatalf("up to 110: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
		INSERT INTO metrics.metrics (board_id, name, period) SELECT id, 'Daily', 'day' FROM metrics.boards;
		INSERT INTO metrics.metrics (board_id, name, period, aggregate) SELECT id, 'To date', 'day', 'last' FROM metrics.boards;
		UPDATE metrics.metrics SET fill_from = (SELECT id FROM metrics.metrics WHERE name = 'To date') WHERE name = 'Daily'`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `UPDATE metrics.metrics SET fill_from = id WHERE name = 'To date'`); err == nil {
		t.Fatal("a metric filling from itself")
	}
	if _, err := provider.DownTo(ctx, 109); err == nil {
		t.Fatal("went down with a metric filling its days")
	}
	if _, err := db.ExecContext(ctx, `UPDATE metrics.metrics SET fill_from = NULL`); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(ctx, 109); err != nil {
		t.Fatalf("down to 109 once no metric fills: %v", err)
	}

	// A metric showing the gap of another keeps 0111 from going down.
	if _, err := provider.UpTo(ctx, 111); err != nil {
		t.Fatalf("up to 111: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
		UPDATE metrics.metrics SET gap_of = (SELECT id FROM metrics.metrics WHERE name = 'Daily') WHERE name = 'To date'`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `UPDATE metrics.metrics SET gap_of = id WHERE name = 'Daily'`); err == nil {
		t.Fatal("a metric showing its own gap")
	}
	if _, err := provider.DownTo(ctx, 110); err == nil {
		t.Fatal("went down with a gap metric")
	}
	if _, err := db.ExecContext(ctx, `UPDATE metrics.metrics SET gap_of = NULL`); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(ctx, 110); err != nil {
		t.Fatalf("down to 110 once no metric shows a gap: %v", err)
	}

	// An analysis keeps 0112 from going down; one per board, kind and period.
	if _, err := provider.UpTo(ctx, 112); err != nil {
		t.Fatalf("up to 112: %v", err)
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO metrics.analyses (board_id, kind, period_start) SELECT id, 'week', '2026-11-23' FROM metrics.boards`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO metrics.analyses (board_id, kind, period_start) SELECT id, 'week', '2026-11-23' FROM metrics.boards`); err == nil {
		t.Fatal("two analyses of one period")
	}
	if _, err := provider.DownTo(ctx, 109); err == nil {
		t.Fatal("went down with an analysis")
	}

	// Chat sources only (0115): a manual source goes with its values, notes
	// and entries, a file source with its versions; the chat source stays,
	// reads again and keeps its value, and a conflict the manual source made
	// goes with it.
	if _, err := provider.UpTo(ctx, 114); err != nil {
		t.Fatalf("up to 114: %v", err)
	}
	if _, err := db.ExecContext(ctx, `
		INSERT INTO metrics.sources (board_id, kind, name) SELECT id, 'manual', 'Typed' FROM metrics.boards;
		INSERT INTO metrics.sources (board_id, kind, name) SELECT id, 'file', 'Sheet' FROM metrics.boards;
		INSERT INTO metrics.points (metric_id, source_id, period_start, value, manual)
			SELECT m.id, s.id, '2026-11-20', CASE s.kind WHEN 'chat' THEN 100 ELSE 150 END, s.kind = 'manual'
			FROM metrics.metrics m, metrics.sources s WHERE m.name = 'Daily' AND s.kind IN ('chat', 'manual');
		INSERT INTO metrics.conflicts (metric_id, period_start, spread, source_ids)
			SELECT metric_id, period_start, 33, array_agg(source_id) FROM metrics.points GROUP BY metric_id, period_start;
		INSERT INTO metrics.notes (source_id, period_start, text, created_by) SELECT id, now(), 'A quiet week', 1 FROM metrics.sources WHERE kind = 'manual';
		INSERT INTO metrics.entry_log (source_id, period_start, kind, value, by_user) SELECT id, now(), 'value', 150, 1 FROM metrics.sources WHERE kind = 'manual';
		INSERT INTO files (public_id, tenant_id, owner_id, kind, mime_type, size, file_name, file_hash, source_hash, object_key)
			VALUES ('fileversionfixture0002', 't1', 1, 'document', 'text/csv', 9, 'b.csv', repeat('b', 64), repeat('b', 64), 'k2');
		INSERT INTO metrics.file_versions (source_id, file_id, file_name, sha256, size)
			SELECT s.id, f.id, 'b.csv', repeat('b', 64), 9 FROM metrics.sources s, files f WHERE s.kind = 'file' AND f.public_id = 'fileversionfixture0002'`); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 115); err != nil {
		t.Fatalf("up to 115: %v", err)
	}
	if n := tables(); n != chatOnly {
		t.Fatalf("tables at 115: %d", n)
	}
	var kinds string
	var reread bool
	if err := db.QueryRowContext(ctx, `SELECT string_agg(kind, ','), bool_and(reread) FROM metrics.sources`).Scan(&kinds, &reread); err != nil || kinds != "chat" || !reread {
		t.Fatalf("sources at 115: %q %v %v", kinds, reread, err)
	}
	var points, conflicts int
	if err := db.QueryRowContext(ctx, `SELECT (SELECT count(*) FROM metrics.points WHERE value = 100), (SELECT count(*) FROM metrics.conflicts)`).Scan(&points, &conflicts); err != nil ||
		points != 1 || conflicts != 0 {
		t.Fatalf("values at 115: %d points, %d conflicts, %v", points, conflicts, err)
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO metrics.sources (board_id, kind, name) SELECT id, 'manual', 'Typed' FROM metrics.boards`); err == nil {
		t.Fatal("a manual source at 115")
	}
	if _, err := provider.DownTo(ctx, 114); err != nil {
		t.Fatalf("down to 114: %v", err)
	}
	if n := tables(); n != all {
		t.Fatalf("tables back at 114: %d", n)
	}
}
