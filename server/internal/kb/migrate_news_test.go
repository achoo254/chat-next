package kb

import (
	"context"
	"strings"
	"testing"

	"app.local/server/internal/store"
	"app.local/server/internal/store/testdb"
)

// dropNews is the migration that removes the news collection.
const dropNews = 27

// newsTables are the tables of the news collection.
var newsTables = []string{"arch_items", "arch_joins", "arch_notes", "arch_settings", "arch_sources",
	"intel_items", "intel_reader", "intel_sources", "intel_sources_settled"}

// Migration 0027 drops every table of the news collection and deletes for
// good the documents its weekly digest and pattern notes became (named in
// kb.arch_notes, of origin arch_digest, or tagged as a digest or pattern
// note) with all that refers to them, queueing their files' objects; every
// other document stays. Going down gives the tables back empty.
func TestMigrateDropsNews(t *testing.T) {
	ctx := context.Background()
	url := testdb.New(t)
	db := openSQL(t, url)
	p := kbProvider(t, db)
	if _, err := p.UpTo(ctx, dropNews-1); err != nil {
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
	u, err := st.UpsertIdPUser(ctx, tenant, store.IdPProfile{Sub: "acc_a", PreferredUsername: "acc_a", Name: "A"})
	if err != nil {
		t.Fatal(err)
	}
	owner := u.ID
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := db.ExecContext(ctx, q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	count := func(q string, args ...any) int {
		t.Helper()
		var n int
		if err := db.QueryRowContext(ctx, q, args...).Scan(&n); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
		return n
	}
	hash := strings.Repeat("a", 64)
	doc := func(title, origin string, tags ...string) string {
		t.Helper()
		id := newUUID()
		exec(`INSERT INTO kb.documents (id, tenant_id, owner_id, scope, title, kind, lang, origin) VALUES ($1, $2, $3, 'personal', $4, 'note', 'vi', $5)`,
			id, tenant, owner, title, origin)
		exec(`INSERT INTO kb.versions (id, document_id, version, title, markdown, author_id, via, content_hash) VALUES ($1, $2, 1, $3, 'text', $4, 'api', $5)`,
			newUUID(), id, title, owner, hash)
		exec(`INSERT INTO kb.search_state (document_id, rules, version, title_tsv) VALUES ($1, 1, 1, '')`, id)
		exec(`INSERT INTO kb.pins (user_id, document_id) VALUES ($1, $2)`, owner, id)
		for _, tag := range tags {
			exec(`INSERT INTO kb.tags (document_id, tag) VALUES ($1, $2)`, id, tag)
		}
		return id
	}
	file := func(docID, key string) {
		t.Helper()
		exec(`INSERT INTO kb.files (id, tenant_id, owner_id, document_id, object_key, sha256, original_name, mime, size, state)
			VALUES ($1, $2, $3, $4, $5, $6, 'a.pdf', 'application/pdf', 1, 'ready')`, newUUID(), tenant, owner, docID, key, hash)
	}

	digest := doc("Kiến trúc tuần", "arch_digest", "kien-truc-tuan")
	exec(`INSERT INTO kb.arch_settings (owner_id) VALUES ($1)`, owner)
	exec(`INSERT INTO kb.arch_notes (owner_id, kind, note_key, document_id, created_at, updated_at) VALUES ($1, 'digest', '2026-W49', $2, now(), now())`,
		owner, digest)
	pattern := doc("Mẫu", "human", "mau-kien-truc")
	captured := doc("Thu từ tin", "arch_digest")
	mapped := doc("Ghi chú được ánh xạ", "human")
	exec(`INSERT INTO kb.arch_notes (owner_id, kind, note_key, document_id, created_at, updated_at) VALUES ($1, 'pattern', 'event-sourcing', $2, now(), now())`,
		owner, mapped)
	file(pattern, "kb/news-file")
	kept := doc("Của tôi", "human", "kien-truc")
	file(kept, "kb/kept-file")
	exec(`INSERT INTO kb.links (id, source_id, target_id, kind) VALUES ($1, $2, $3, 'wikilink')`, newUUID(), kept, digest)

	if _, err := p.UpTo(ctx, dropNews); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{digest, pattern, captured, mapped} {
		for _, table := range []string{"documents", "versions", "tags", "pins", "search_state"} {
			col := "document_id"
			if table == "documents" {
				col = "id"
			}
			if n := count(`SELECT count(*) FROM kb.`+table+` WHERE `+col+` = $1`, id); n != 0 {
				t.Errorf("%s of %s left: %d", table, id, n)
			}
		}
	}
	if n := count(`SELECT count(*) FROM kb.links`); n != 0 {
		t.Errorf("links to a deleted document left: %d", n)
	}
	if n := count(`SELECT count(*) FROM kb.files WHERE object_key = 'kb/news-file'`); n != 0 {
		t.Error("the file of a deleted document is left")
	}
	if n := count(`SELECT count(*) FROM public.kb_object_trash WHERE object_key = 'kb/news-file' AND tenant_id = $1`, tenant); n != 1 {
		t.Error("the object of a deleted document's file was not queued")
	}
	if n := count(`SELECT count(*) FROM kb.documents WHERE id = $1`, kept); n != 1 {
		t.Error("another document was deleted")
	}
	if n := count(`SELECT count(*) FROM kb.versions WHERE document_id = $1`, kept); n != 1 {
		t.Error("another document lost its version")
	}
	if n := count(`SELECT count(*) FROM kb.files WHERE object_key = 'kb/kept-file'`); n != 1 {
		t.Error("another document's file was deleted")
	}
	if n := count(`SELECT count(*) FROM pg_tables WHERE schemaname = 'kb' AND tablename = ANY($1)`, newsTables); n != 0 {
		t.Errorf("news tables left: %d", n)
	}

	if _, err := p.DownTo(ctx, dropNews-1); err != nil {
		t.Fatalf("down: %v", err)
	}
	if n := count(`SELECT count(*) FROM pg_tables WHERE schemaname = 'kb' AND tablename = ANY($1)`, newsTables); n != len(newsTables) {
		t.Errorf("after down: %d news tables, want %d", n, len(newsTables))
	}
	if n := count(`SELECT count(*) FROM kb.arch_settings`); n != 0 {
		t.Errorf("after down: %d architecture settings, want none", n)
	}
	if _, err := p.UpTo(ctx, dropNews); err != nil {
		t.Fatalf("up again: %v", err)
	}
}
