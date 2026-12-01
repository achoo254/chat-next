package kb

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
)

// An account deletion stops sharing and deletes everything of the account,
// its files' objects included, and logs it; it is refused for an account
// the chat did not delete, and in legacy.
func TestDeleteAccount(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	victim, other := Viewer{e.gone}, Viewer{e.other}
	d := e.doc(e.gone, "Mine", "x")
	e.publish(d.ID)
	e.exec(`INSERT INTO kb.share_links (id, document_id, token_hash, created_by) VALUES (gen_random_uuid(), $1, repeat('a', 64), $2)`, d.ID, e.gone)
	f := e.mustUpload(victim, "a.md", []byte("# tệp\n"))
	c, err := e.svc.CreateCollection(ctx, victim, NewCollection{Name: "C"}, "")
	if err != nil {
		t.Fatal(err)
	}
	theirs := e.doc(e.other, "Theirs", "x")
	e.publish(theirs.ID)
	if err := e.svc.SetPinned(ctx, victim, theirs.ID, true, ""); err != nil {
		t.Fatal(err)
	}
	key := e.keyOf(f.File.ID)

	if _, err := e.svc.DeleteAccount(ctx, e.gone); !errors.Is(err, ErrForbidden) {
		t.Fatalf("an account the chat did not delete: %v", err)
	}
	e.deleteAccount(e.gone)
	// The hold does not stop it.
	e.hold(true)
	res, err := e.svc.DeleteAccount(ctx, e.gone)
	if err != nil {
		t.Fatal(err)
	}
	if res.Documents != 2 || res.Files != 1 || res.Collections != 1 {
		t.Fatalf("deleted %+v", res)
	}
	for _, q := range []string{
		`SELECT count(*) FROM kb.documents WHERE owner_id = $1`, `SELECT count(*) FROM kb.files WHERE owner_id = $1`,
		`SELECT count(*) FROM kb.collections WHERE owner_id = $1`, `SELECT count(*) FROM kb.pins WHERE user_id = $1`,
		`SELECT count(*) FROM kb.share_links WHERE created_by = $1`,
	} {
		if n := e.count(q, e.gone); n != 0 {
			t.Fatalf("%s: %d left", q, n)
		}
	}
	_ = c
	evs := e.events()
	if last := evs[len(evs)-1]; last.Kind != EventDeleteAccount || last.User != e.gone {
		t.Fatalf("logged %+v", last)
	}
	// Objects go once no backup holds them; under the hold the queue waits
	// (object deletion is a content write).
	e.hold(false)
	if _, err := e.svc.CollectObjects(ctx); err != nil {
		t.Fatal(err)
	}
	if e.objectExists(key) {
		t.Fatal("the account's object stayed")
	}
	if _, err := e.svc.GetDocument(ctx, other, theirs.ID); err != nil {
		t.Fatalf("another account's document: %v", err)
	}
	// Again: nothing to do, nothing logged.
	before := len(e.frames())
	if res, err := e.svc.DeleteAccount(ctx, e.gone); err != nil || res.any() || len(e.frames()) != before {
		t.Fatalf("again: %+v %v", res, err)
	}

	// Legacy refuses; the daily sweep does it once the switch allows.
	f2 := newFixture(t)
	f2.to(StateLegacy)
	f2.deleteAccount(f2.gone)
	if _, err := f2.svc.DeleteAccount(ctx, f2.gone); !errors.Is(err, ErrClosed) {
		t.Fatalf("legacy: %v", err)
	}
}

// The daily housekeeping deletes the data of accounts deleted while the
// knowledge base refused it, and drops set-aside schemas past their time,
// never one it did not name.
func TestSweepAndSetAsideSchemas(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	d := f.doc(f.gone, "Of gone", "x")
	f.deleteAccount(f.gone)
	old, fresh := voidName(testClock.Add(-(VoidRetentionDays+1)*day)), voidName(testClock)
	for _, schema := range []string{old, fresh, "kb_void_other"} {
		f.exec(`CREATE SCHEMA ` + schema + `; CREATE TABLE ` + schema + `.documents (id uuid, owner_id bigint);
			CREATE TABLE ` + schema + `.files (id uuid, owner_id bigint, object_key text)`)
		f.exec(`INSERT INTO `+schema+`.documents VALUES (gen_random_uuid(), $1), (gen_random_uuid(), $2)`, f.gone, f.owner)
		f.exec(`INSERT INTO `+schema+`.files VALUES (gen_random_uuid(), $1, 'kb/void-`+strings.ReplaceAll(schema, "_", "-")+`')`, f.gone)
	}
	r, err := f.svc.PurgeExpired(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if r.Accounts != 1 || r.Voids != 1 {
		t.Fatalf("purge expired %+v", r)
	}
	if f.count(`SELECT count(*) FROM kb.documents WHERE id = $1`, d.ID) != 0 {
		t.Fatal("the deleted account's document stayed")
	}
	if f.count(`SELECT count(*) FROM pg_namespace WHERE nspname = $1`, old) != 0 {
		t.Fatal("the expired set-aside schema stayed")
	}
	for _, schema := range []string{fresh, "kb_void_other"} {
		if f.count(`SELECT count(*) FROM `+schema+`.documents WHERE owner_id = $1`, f.gone) != 0 ||
			f.count(`SELECT count(*) FROM `+schema+`.files`) != 0 {
			t.Fatalf("%s keeps the deleted account's rows", schema)
		}
		if f.count(`SELECT count(*) FROM `+schema+`.documents WHERE owner_id = $1`, f.owner) != 1 {
			t.Fatalf("%s lost another account's rows", schema)
		}
	}
	if f.count(`SELECT count(*) FROM kb_object_trash WHERE object_key LIKE 'kb/void-%'`) != 3 {
		t.Fatal("the objects of set-aside files were not queued")
	}
}

// zipSink collects the export in memory; cap bounds the files.
type zipSink struct {
	entries map[string]*bytes.Buffer
	cap     int64
}

func (z *zipSink) Text(name string) (io.Writer, error) {
	b := &bytes.Buffer{}
	z.entries[name] = b
	return b, nil
}

func (z *zipSink) File(name string, size int64) (io.Writer, bool, error) {
	if size > z.cap {
		return nil, false, nil
	}
	z.cap -= size
	w, err := z.Text(name)
	return w, true, err
}

// The export holds the account's documents (the trash too) with every
// version's Markdown, its collections and its files within the cap, and
// nothing of others.
func TestExportAccount(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me := Viewer{e.owner}
	d := e.doc(e.owner, "Bài một", "v1")
	if _, err := e.svc.EditDocument(ctx, me, d.ID, Edit{BaseVersion: 1, Title: "Bài một", Markdown: "v2"}, ""); err != nil {
		t.Fatal(err)
	}
	trashed := e.doc(e.owner, "Bỏ", "x")
	if _, err := e.svc.TrashDocument(ctx, me, trashed.ID, ""); err != nil {
		t.Fatal(err)
	}
	small := e.mustUpload(me, "nhỏ.md", []byte("# nhỏ\n"))
	big := e.mustUpload(me, "lớn.md", []byte("# lớn\n"+strings.Repeat("x", 4000)))
	e.doc(e.other, "Of other", "secret of other")
	sink := &zipSink{entries: map[string]*bytes.Buffer{}, cap: 1000}
	if err := e.svc.ExportAccount(ctx, e.owner, sink); err != nil {
		t.Fatal(err)
	}
	var docs []struct {
		ID       string `json:"id"`
		Title    string `json:"title"`
		Versions []struct {
			Version      int     `json:"version"`
			MarkdownFile *string `json:"markdown_file"`
		} `json:"versions"`
	}
	if err := json.Unmarshal(sink.entries["kb/documents.json"].Bytes(), &docs); err != nil {
		t.Fatal(err)
	}
	if len(docs) != 4 {
		t.Fatalf("%d documents exported, want 4 (two notes, two files)", len(docs))
	}
	if got := sink.entries["kb/documents/"+d.ID+"/v1.md"]; got == nil || got.String() != "v1" {
		t.Fatal("version 1 missing")
	}
	if got := sink.entries["kb/documents/"+d.ID+"/v2.md"]; got == nil || got.String() != "v2" {
		t.Fatal("version 2 missing")
	}
	if sink.entries["kb/documents/"+trashed.ID+"/v1.md"] == nil {
		t.Fatal("the trash is missing")
	}
	var files []exportFile
	if err := json.Unmarshal(sink.entries["kb/files.json"].Bytes(), &files); err != nil {
		t.Fatal(err)
	}
	included := map[string]bool{}
	for _, f := range files {
		included[f.ID] = f.Included
	}
	if len(files) != 2 || !included[small.File.ID] || included[big.File.ID] {
		t.Fatalf("files %+v", files)
	}
	if got := sink.entries["kb/files/"+small.File.ID+"-nhỏ.md"]; got == nil || got.String() != "# nhỏ\n" {
		t.Fatal("the small file's bytes are missing")
	}
	for name, b := range sink.entries {
		if strings.Contains(b.String(), "secret of other") || strings.Contains(b.String(), "token_hash") {
			t.Fatalf("%s holds what is not the account's", name)
		}
	}
	for _, name := range []string{"kb/collections.json", "kb/pins.json", "kb/reading_progress.json", "kb/chat_ai_settings.json"} {
		if sink.entries[name] == nil {
			t.Fatalf("%s missing", name)
		}
	}
	// Before the knowledge base is in the chat, there is nothing to export.
	f2 := newFixture(t)
	f2.to(StateLegacy, StateFrozen)
	if err := f2.svc.ExportAccount(ctx, f2.owner, sink); !errors.Is(err, ErrClosed) {
		t.Fatalf("frozen: %v", err)
	}
}
