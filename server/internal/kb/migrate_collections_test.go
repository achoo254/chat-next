package kb

import (
	"context"
	"database/sql"
	"io/fs"
	"slices"
	"strings"
	"testing"

	"app.local/server/internal/store"
	"app.local/server/internal/store/testdb"
	"github.com/pressly/goose/v3"
)

// kbProvider is the knowledge base migration set on db, as Migrate runs it.
func kbProvider(t *testing.T, db *sql.DB) *goose.Provider {
	t.Helper()
	set, err := fs.Sub(migrationsFS, "migrations")
	if err != nil {
		t.Fatal(err)
	}
	p, err := goose.NewProvider(goose.DialectPostgres, db, set, goose.WithDisableGlobalRegistry(true), goose.WithTableName(versionTable))
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// Migration 0022 turns the collections people made into tags and deletes
// them; the memory and «AI ghi» trees stay, every document stays, and what
// was hidden from AI through a collection stays hidden.
func TestMigrateDropsUserCollections(t *testing.T) {
	ctx := context.Background()
	url := testdb.New(t)
	db := openSQL(t, url)
	p := kbProvider(t, db)
	if _, err := p.UpTo(ctx, 21); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	if err := st.EnsureTenant(ctx, tenant, "hoandat.com", "hoandat.com"); err != nil {
		t.Fatal(err)
	}
	user := func(sub string) int64 {
		u, err := st.UpsertIdPUser(ctx, tenant, store.IdPProfile{Sub: sub, PreferredUsername: sub, Name: sub})
		if err != nil {
			t.Fatal(err)
		}
		return u.ID
	}
	a, b := user("acc_a"), user("acc_b")
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := db.ExecContext(ctx, q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	coll := func(owner int64, parent, name, purpose string, hidden bool) string {
		t.Helper()
		id := newUUID()
		exec(`INSERT INTO kb.collections (id, tenant_id, owner_id, parent_id, name, purpose, hidden_from_ai) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			id, tenant, owner, nullIfEmpty(parent), name, nullIfEmpty(purpose), hidden)
		return id
	}
	doc := func(owner int64, in, title string, tags ...string) string {
		t.Helper()
		id := newUUID()
		exec(`INSERT INTO kb.documents (id, tenant_id, owner_id, scope, collection_id, title, kind, lang) VALUES ($1, $2, $3, 'library', $4, $5, 'note', 'vi')`,
			id, tenant, owner, nullIfEmpty(in), title)
		exec(`INSERT INTO kb.search_state (document_id, rules, version, title_tsv) VALUES ($1, 1, 0, '')`, id)
		for _, tag := range tags {
			exec(`INSERT INTO kb.tags (document_id, tag) VALUES ($1, $2)`, id, tag)
		}
		return id
	}

	// A's own tree, two deep, with a name to collapse and one too long.
	infra := coll(a, "", "Hạ  tầng", "", false)
	core := coll(a, infra, "Mạng lõi", "", false)
	long := coll(a, core, strings.Repeat("Dài ", 20), "", false)
	inCore := doc(a, core, "In core", "mạng LÕI", "Riêng")
	inInfra := doc(a, infra, "In infra")
	inLong := doc(a, long, "In long")
	trashed := doc(a, core, "Trashed")
	exec(`UPDATE kb.documents SET deleted_at = now() WHERE id = $1`, trashed)
	full := make([]string, 31)
	for i := range full {
		full[i] = "t" + strings.Repeat("x", i)
	}
	crowded := doc(a, core, "Crowded", full...)
	// A tree hidden from AI at the top.
	secret := coll(a, "", "Bí mật", "", true)
	inSecret := doc(a, coll(a, secret, "Con", "", false), "In secret")
	// The system trees: the memory with a topic collection below it, and «AI ghi».
	memory := coll(a, "", "Trí nhớ", "memory", false)
	topics := coll(a, memory, "Chủ đề", "", false)
	inTopics := doc(a, topics, "In topics")
	inbox := coll(a, "", "AI ghi", "ai_inbox", false)
	inInbox := doc(a, inbox, "In inbox")
	// B put its «AI ghi» under a collection of its own.
	wrapper := coll(b, "", "Bọc", "", false)
	inboxB := coll(b, wrapper, "AI ghi", "ai_inbox", false)
	inInboxB := doc(b, inboxB, "In B's inbox")
	loose := doc(a, "", "Loose", "x")
	exec(`INSERT INTO kb.arch_settings (owner_id) VALUES ($1)`, a)
	exec(`UPDATE kb.arch_settings SET notes_collection_id = $2 WHERE owner_id = $1`, a, infra)

	if _, err := p.UpTo(ctx, 22); err != nil {
		t.Fatal(err)
	}

	tags := func(id string) []string {
		t.Helper()
		var out []string
		rows, err := db.QueryContext(ctx, `SELECT tag FROM kb.tags WHERE document_id = $1 ORDER BY tag`, id)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var tag string
			if err := rows.Scan(&tag); err != nil {
				t.Fatal(err)
			}
			out = append(out, tag)
		}
		slices.Sort(out)
		return out
	}
	one := func(q string, args ...any) string {
		t.Helper()
		var v sql.NullString
		if err := db.QueryRowContext(ctx, q, args...).Scan(&v); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
		return v.String
	}
	longTag := strings.TrimSpace(strings.Repeat("Dài ", 16))
	for id, want := range map[string][]string{
		inCore:   {"Hạ tầng", "Riêng", "mạng LÕI"}, // "Mạng lõi" is there, case aside
		inInfra:  {"Hạ tầng"},
		inLong:   {longTag, "Hạ tầng", "Mạng lõi"},
		trashed:  {"Hạ tầng", "Mạng lõi"},
		inSecret: {"Bí mật", "Con"},
		inTopics: nil, inInbox: nil, inInboxB: nil, loose: {"x"},
	} {
		if got := tags(id); !slices.Equal(got, want) {
			t.Errorf("tags of %s: %q, want %q", id, got, want)
		}
	}
	// 31 tags: only the nearest name fits under 32.
	if got := tags(crowded); len(got) != 32 || !slices.Contains(got, "Mạng lõi") || slices.Contains(got, "Hạ tầng") {
		t.Errorf("crowded tags: %q", got)
	}
	for id, want := range map[string]string{
		inCore: "", inInfra: "", inLong: "", trashed: "", inSecret: "", crowded: "",
		inTopics: topics, inInbox: inbox, inInboxB: inboxB, loose: "",
	} {
		if got := one(`SELECT collection_id::text FROM kb.documents WHERE id = $1`, id); got != want {
			t.Errorf("collection of %s: %q, want %q", id, got, want)
		}
	}
	if one(`SELECT hidden_from_ai::text FROM kb.documents WHERE id = $1`, inSecret) != "true" ||
		one(`SELECT kb.ai_hidden($1)::text`, inSecret) != "true" || one(`SELECT hidden_from_ai::text FROM kb.documents WHERE id = $1`, inCore) != "false" {
		t.Error("hidden from AI was not carried down to the document alone")
	}
	if got := one(`SELECT former_collections::text FROM kb.documents WHERE id = $1`, inLong); !strings.Contains(got, long) ||
		strings.Index(got, long) > strings.Index(got, core) || strings.Index(got, core) > strings.Index(got, infra) {
		t.Errorf("former collections of the long one, nearest first: %s", got)
	}
	if one(`SELECT former_collections::text FROM kb.documents WHERE id = $1`, inTopics) != "" {
		t.Error("a memory document got former collections")
	}
	if one(`SELECT string_agg(rules::text, ',' ORDER BY rules) FROM kb.search_state WHERE document_id IN ($1, $2)`, inCore, loose) != "1,32767" {
		t.Error("the converted document's index is not marked stale, or another one is")
	}
	var left []string
	rows, err := db.QueryContext(ctx, `SELECT id::text FROM kb.collections ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		left = append(left, id)
	}
	_ = rows.Close()
	want := []string{memory, topics, inbox, inboxB}
	slices.Sort(want)
	if !slices.Equal(left, want) {
		t.Errorf("collections left %v, want %v", left, want)
	}
	if one(`SELECT coalesce(parent_id::text, '') FROM kb.collections WHERE id = $1`, inboxB) != "" {
		t.Error("B's «AI ghi» did not come back to the top level")
	}
	if one(`SELECT coalesce(notes_collection_id::text, '') FROM kb.arch_settings WHERE owner_id = $1`, a) != "" {
		t.Error("the architecture notes collection is still set")
	}
	if one(`SELECT count(*)::text FROM kb.documents`) != "10" {
		t.Error("documents were lost")
	}
	// A new top-level collection must have a purpose; one below a system collection need not.
	if _, err := db.ExecContext(ctx, `INSERT INTO kb.collections (id, tenant_id, owner_id, name) VALUES ($1, $2, $3, 'Mới')`, newUUID(), tenant, a); err == nil {
		t.Error("a top-level collection without a purpose was made")
	}
	exec(`INSERT INTO kb.collections (id, tenant_id, owner_id, parent_id, name) VALUES ($1, $2, $3, $4, 'Chủ đề 2')`, newUUID(), tenant, a, memory)

	// Down keeps the data and drops only the check; up again adds nothing.
	if _, err := p.DownTo(ctx, 21); err != nil {
		t.Fatal(err)
	}
	if _, err := p.UpTo(ctx, 22); err != nil {
		t.Fatal(err)
	}
	if got := tags(inCore); len(got) != 3 {
		t.Errorf("tags after down and up: %q", got)
	}
}

// A collection chain that loops is refused: nothing can tell its top.
func TestMigrateDropsUserCollectionsRefusesALoop(t *testing.T) {
	ctx := context.Background()
	url := testdb.New(t)
	db := openSQL(t, url)
	p := kbProvider(t, db)
	if _, err := p.UpTo(ctx, 21); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	if err := st.EnsureTenant(ctx, tenant, "hoandat.com", "hoandat.com"); err != nil {
		t.Fatal(err)
	}
	u, err := st.UpsertIdPUser(ctx, tenant, store.IdPProfile{Sub: "acc_loop", PreferredUsername: "loop", Name: "loop"})
	if err != nil {
		t.Fatal(err)
	}
	x, y := newUUID(), newUUID()
	for _, q := range [][]any{
		{`INSERT INTO kb.collections (id, tenant_id, owner_id, name) VALUES ($1, $2, $3, 'X')`, x, tenant, u.ID},
		{`INSERT INTO kb.collections (id, tenant_id, owner_id, parent_id, name) VALUES ($1, $2, $3, $4, 'Y')`, y, tenant, u.ID, x},
		{`UPDATE kb.collections SET parent_id = $2 WHERE id = $1`, x, y},
	} {
		if _, err := db.ExecContext(ctx, q[0].(string), q[1:]...); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := p.UpTo(ctx, 22); err == nil || !strings.Contains(err.Error(), "top-level") {
		t.Fatalf("a loop migrated: %v", err)
	}
	var n int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM kb.collections`).Scan(&n); err != nil || n != 2 {
		t.Fatalf("the failed migration changed collections: %d %v", n, err)
	}
}
