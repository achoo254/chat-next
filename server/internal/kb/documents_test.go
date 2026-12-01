package kb

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestCreateAndEditWithVersions(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	d, err := f.svc.CreateDocument(ctx, me, NewDocument{Title: "  Ghi chú  ", Markdown: "# Ghi chú\n\nmột", Kind: "note", Lang: "vi"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if d.Title != "Ghi chú" || d.Version != 1 || d.Scope != ScopePersonal || d.IsPublic || d.OwnerID != f.owner {
		t.Fatalf("created: %+v", d)
	}
	d2, err := f.svc.EditDocument(ctx, me, d.ID, Edit{BaseVersion: 1, Title: "Ghi chú", Markdown: "# Ghi chú\n\nhai", Summary: "two"}, "")
	if err != nil || d2.Version != 2 {
		t.Fatalf("edit: %+v %v", d2, err)
	}
	// The same text again writes nothing.
	d3, err := f.svc.EditDocument(ctx, me, d.ID, Edit{BaseVersion: 2, Title: "Ghi chú", Markdown: "# Ghi chú\n\nhai"}, "")
	if err != nil || d3.Version != 2 {
		t.Fatalf("unchanged edit: %+v %v", d3, err)
	}
	// From a stale base: a conflict, nothing written.
	_, err = f.svc.EditDocument(ctx, me, d.ID, Edit{BaseVersion: 1, Title: "Ghi chú", Markdown: "lost?"}, "")
	var conflict *ConflictError
	if !errors.As(err, &conflict) || conflict.Current != 2 || !errors.Is(err, ErrConflict) {
		t.Fatalf("stale edit: %v", err)
	}
	got, err := f.svc.GetDocument(ctx, me, d.ID)
	if err != nil || got.Markdown != "# Ghi chú\n\nhai" {
		t.Fatalf("after conflict: %q %v", got.Markdown, err)
	}
	// Versions are immutable in the database too.
	if _, err := f.st.Pool().Exec(ctx, `UPDATE kb.versions SET markdown = 'x' WHERE document_id = $1`, d.ID); err == nil {
		t.Fatal("a version was changed")
	}
	v1, err := f.svc.GetVersion(ctx, me, d.ID, 1)
	if err != nil || v1.Markdown != "# Ghi chú\n\nmột" || v1.ContentHash != contentHash(v1.Markdown) || v1.AuthorID != f.owner {
		t.Fatalf("version 1: %+v %v", v1, err)
	}
	// Restore copies version 1 as version 3, from the current base only.
	_, err = f.svc.RestoreVersion(ctx, me, d.ID, 1, 1, "")
	isErr(t, err, ErrConflict, "stale restore")
	r, err := f.svc.RestoreVersion(ctx, me, d.ID, 1, 2, "")
	if err != nil || r.Version != 3 {
		t.Fatalf("restore: %+v %v", r, err)
	}
	vs, err := f.svc.ListVersions(ctx, me, d.ID)
	if err != nil || len(vs) != 3 || vs[0].Via != "restore" || vs[0].RestoredFrom != 1 || vs[1].Summary != "two" {
		t.Fatalf("history: %+v %v", vs, err)
	}
	_, err = f.svc.RestoreVersion(ctx, me, d.ID, 9, 3, "")
	isErr(t, err, ErrNotFound, "restore a missing version")

	// Bounds.
	for name, in := range map[string]NewDocument{
		"kind":  {Title: "x", Kind: "office", Lang: "vi"},
		"lang":  {Title: "x", Kind: "note", Lang: "fr"},
		"scope": {Title: "x", Kind: "note", Lang: "vi", Scope: "shared"},
		"title": {Title: string(make([]rune, MaxTitleChars+1)), Kind: "note", Lang: "vi"},
		"utf8":  {Title: "\xff", Kind: "note", Lang: "vi"},
	} {
		_, err := f.svc.CreateDocument(ctx, me, in, "")
		isErr(t, err, ErrInvalid, name)
	}
}

func TestConcurrentEditsOneWins(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	d := f.doc(f.owner, "Race", "v1")
	var wg sync.WaitGroup
	var won, conflicts atomic.Int64
	for i := range 8 {
		wg.Go(func() {
			_, err := f.svc.EditDocument(ctx, Viewer{f.owner}, d.ID, Edit{BaseVersion: 1, Title: "Race", Markdown: string(rune('a' + i))}, "")
			switch {
			case err == nil:
				won.Add(1)
			case errors.Is(err, ErrConflict):
				conflicts.Add(1)
			default:
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if won.Load() != 1 || conflicts.Load() != 7 || f.count(`SELECT count(*) FROM kb.versions WHERE document_id = $1`, d.ID) != 2 {
		t.Fatalf("won %d, conflicts %d", won.Load(), conflicts.Load())
	}
}

func TestOperationIDs(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	in := NewDocument{Title: "Once", Markdown: "x", Kind: "note", Lang: "vi"}
	a, err := f.svc.CreateDocument(ctx, me, in, "op-1")
	if err != nil {
		t.Fatal(err)
	}
	b, err := f.svc.CreateDocument(ctx, me, in, "op-1")
	if err != nil || b.ID != a.ID || b.Version != a.Version || !b.CreatedAt.Equal(a.CreatedAt) {
		t.Fatalf("same id again: %+v %v", b, err)
	}
	if n := f.count(`SELECT count(*) FROM kb.documents WHERE owner_id = $1`, f.owner); n != 1 {
		t.Fatalf("documents: %d", n)
	}
	// The same id for another request, or another kind of write, is refused.
	_, err = f.svc.CreateDocument(ctx, me, NewDocument{Title: "Other", Markdown: "x", Kind: "note", Lang: "vi"}, "op-1")
	isErr(t, err, ErrOpReused, "same id, other request")
	_, err = f.svc.TrashDocument(ctx, me, a.ID, "op-1")
	isErr(t, err, ErrOpReused, "same id, other kind")
	// Ids are per user.
	if _, err := f.svc.CreateDocument(ctx, Viewer{f.other}, in, "op-1"); err != nil {
		t.Fatal(err)
	}
	_, err = f.svc.CreateDocument(ctx, me, in, "bad id!")
	isErr(t, err, ErrInvalid, "malformed id")
	// A failed write keeps no id: sent again it runs again.
	_, err = f.svc.EditDocument(ctx, me, a.ID, Edit{BaseVersion: 5, Title: "Once", Markdown: "y"}, "op-2")
	isErr(t, err, ErrConflict, "stale with id")
	if _, err := f.svc.EditDocument(ctx, me, a.ID, Edit{BaseVersion: 5, Title: "Once", Markdown: "y"}, "op-2"); !errors.Is(err, ErrConflict) {
		t.Fatalf("again: %v", err)
	}
	// An edit sent twice (a lost answer) writes one version and answers the
	// same both times, even after a later edit.
	e1, err := f.svc.EditDocument(ctx, me, a.ID, Edit{BaseVersion: 1, Title: "Once", Markdown: "y"}, "op-3")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.EditDocument(ctx, me, a.ID, Edit{BaseVersion: 2, Title: "Once", Markdown: "z"}, ""); err != nil {
		t.Fatal(err)
	}
	e2, err := f.svc.EditDocument(ctx, me, a.ID, Edit{BaseVersion: 1, Title: "Once", Markdown: "y"}, "op-3")
	if err != nil || e2.Version != e1.Version || e2.Version != 2 {
		t.Fatalf("replayed edit: %+v %v", e2, err)
	}

	// The same id sent at once from many places: one document.
	var wg sync.WaitGroup
	ids := make([]string, 8)
	for i := range ids {
		wg.Go(func() {
			d, err := f.svc.CreateDocument(ctx, me, NewDocument{Title: "Burst", Markdown: "x", Kind: "note", Lang: "en"}, "op-burst")
			if err != nil {
				t.Error(err)
				return
			}
			ids[i] = d.ID
		})
	}
	wg.Wait()
	for _, id := range ids {
		if id != ids[0] {
			t.Fatalf("burst made %v", ids)
		}
	}
	if n := f.count(`SELECT count(*) FROM kb.documents WHERE title = 'Burst'`); n != 1 {
		t.Fatalf("burst documents: %d", n)
	}
}

func TestMoveOrderScopeAndTags(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	top, err := f.svc.CreateCollection(ctx, me, NewCollection{Name: "Top"}, "")
	if err != nil {
		t.Fatal(err)
	}
	sub, err := f.svc.CreateCollection(ctx, me, NewCollection{Name: "Sub", ParentID: top.ID}, "")
	if err != nil {
		t.Fatal(err)
	}
	d, err := f.svc.CreateDocument(ctx, me, NewDocument{Title: "Doc", Markdown: "x", Kind: "note", Lang: "vi", Scope: ScopeLibrary, CollectionID: top.ID}, "")
	if err != nil || d.CollectionID != top.ID || d.Scope != ScopeLibrary {
		t.Fatalf("create in collection: %+v %v", d, err)
	}
	f.publish(d.ID)
	m, err := f.svc.MoveDocument(ctx, me, d.ID, Placement{CollectionID: sub.ID, SortOrder: 7}, "")
	if err != nil || m.CollectionID != sub.ID || m.SortOrder != 7 || m.Scope != ScopeLibrary || !m.IsPublic {
		t.Fatalf("move: %+v %v", m, err)
	}
	m, err = f.svc.MoveDocument(ctx, me, d.ID, Placement{}, "")
	if err != nil || m.CollectionID != "" || m.Scope != ScopeLibrary {
		t.Fatalf("move to top: %+v %v", m, err)
	}
	// The trash and back keep the scope.
	if _, err := f.svc.TrashDocument(ctx, me, d.ID, ""); err != nil {
		t.Fatal(err)
	}
	r, err := f.svc.RestoreFromTrash(ctx, me, d.ID, "")
	if err != nil || r.Scope != ScopeLibrary || r.DeletedAt != nil {
		t.Fatalf("restored: %+v %v", r, err)
	}
	s, err := f.svc.SetScope(ctx, me, d.ID, ScopePersonal, "")
	if err != nil || s.Scope != ScopePersonal {
		t.Fatalf("set scope: %+v %v", s, err)
	}
	lib, err := f.svc.ListMyDocuments(ctx, me, ScopeLibrary)
	if err != nil || len(lib) != 0 {
		t.Fatalf("library list: %v %v", lib, err)
	}

	// Collections never go inside themselves.
	_, err = f.svc.MoveCollection(ctx, me, top.ID, Placement{CollectionID: sub.ID}, "")
	isErr(t, err, ErrInvalid, "cycle")
	_, err = f.svc.MoveCollection(ctx, me, top.ID, Placement{CollectionID: top.ID}, "")
	isErr(t, err, ErrInvalid, "into itself")
	moved, err := f.svc.MoveCollection(ctx, me, sub.ID, Placement{SortOrder: 2}, "")
	if err != nil || moved.ParentID != "" || moved.SortOrder != 2 {
		t.Fatalf("move collection: %+v %v", moved, err)
	}
	// Depth is bounded.
	parent := top.ID
	for range maxCollectionDepth - 1 {
		c, err := f.svc.CreateCollection(ctx, me, NewCollection{Name: "deep", ParentID: parent}, "")
		if err != nil {
			t.Fatal(err)
		}
		parent = c.ID
	}
	_, err = f.svc.CreateCollection(ctx, me, NewCollection{Name: "too deep", ParentID: parent}, "")
	isErr(t, err, ErrInvalid, "too deep")
	_, err = f.svc.MoveCollection(ctx, me, sub.ID, Placement{CollectionID: parent}, "")
	isErr(t, err, ErrInvalid, "moved too deep")

	tagged, err := f.svc.SetTags(ctx, me, d.ID, []string{" go ", "Go", "", "linux  kernel"}, "")
	if err != nil || len(tagged.Tags) != 2 || tagged.Tags[0] != "go" || tagged.Tags[1] != "linux kernel" {
		t.Fatalf("tags: %+v %v", tagged.Tags, err)
	}
	cleared, err := f.svc.SetTags(ctx, me, d.ID, nil, "")
	if err != nil || len(cleared.Tags) != 0 {
		t.Fatalf("cleared: %v %v", cleared.Tags, err)
	}
	_, err = f.svc.SetTags(ctx, me, d.ID, []string{string(make([]rune, MaxTagChars+1))}, "")
	isErr(t, err, ErrInvalid, "long tag")
}

func TestPins(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	a, b := f.doc(f.owner, "A", "x"), f.doc(f.owner, "B", "x")
	theirs := f.doc(f.other, "Theirs", "x")
	f.publish(theirs.ID)
	me := Viewer{f.owner}
	for _, id := range []string{b.ID, a.ID, theirs.ID, a.ID} {
		if err := f.svc.SetPinned(ctx, me, id, true, ""); err != nil {
			t.Fatal(err)
		}
	}
	pins, err := f.svc.ListPins(ctx, me)
	if err != nil || len(pins) != 3 || pins[0].ID != b.ID || pins[1].ID != a.ID || pins[2].ID != theirs.ID {
		t.Fatalf("pins: %v %v", pins, err)
	}
	// The other document turns private: the pin stops showing, and can
	// still be removed.
	f.exec(`UPDATE kb.documents SET is_public = false WHERE id = $1`, theirs.ID)
	if pins, _ := f.svc.ListPins(ctx, me); len(pins) != 2 {
		t.Fatalf("pins after unpublish: %v", pins)
	}
	if err := f.svc.SetPinned(ctx, me, theirs.ID, false, ""); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT count(*) FROM kb.pins WHERE user_id = $1`, f.owner); n != 2 {
		t.Fatalf("pin rows: %d", n)
	}
}

func TestTrashAndPurge(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	target := f.doc(f.owner, "Target", "x")
	d := f.doc(f.owner, "Doomed", "links to [[Target]]")
	if _, err := f.svc.EditDocument(ctx, me, d.ID, Edit{BaseVersion: 1, Title: "Doomed", Markdown: "still [[Target]]"}, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.SetTags(ctx, me, d.ID, []string{"t"}, ""); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.SetPinned(ctx, me, d.ID, true, ""); err != nil {
		t.Fatal(err)
	}
	f.exec(`INSERT INTO kb.share_links (id, document_id, token_hash, created_by) VALUES ($1, $2, $3, $4)`,
		newUUID(), d.ID, contentHash("token"), f.owner)
	if _, err := f.svc.TrashDocument(ctx, me, d.ID, ""); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT count(*) FROM kb.share_links WHERE document_id = $1 AND revoked_at IS NULL`, d.ID); n != 0 {
		t.Fatalf("live links after trash: %d", n)
	}
	_, err := f.svc.TrashDocument(ctx, me, d.ID, "")
	isErr(t, err, ErrNotFound, "trash twice")
	// Backlinks of the target no longer show the trashed document.
	l, err := f.svc.DocumentLinks(ctx, me, target.ID)
	if err != nil || len(l.Backlinks) != 0 {
		t.Fatalf("backlinks after trash: %+v %v", l, err)
	}

	// Not yet 30 days: nothing purged.
	f.clock = f.clock.Add(29 * day)
	res, err := f.svc.PurgeExpired(ctx)
	if err != nil || res.Documents != 0 {
		t.Fatalf("early purge: %+v %v", res, err)
	}
	f.clock = f.clock.Add(2 * day)
	res, err = f.svc.PurgeExpired(ctx)
	if err != nil || res.Documents != 1 {
		t.Fatalf("purge: %+v %v", res, err)
	}
	for _, table := range []string{"kb.versions", "kb.tags", "kb.pins", "kb.share_links"} {
		if n := f.count(`SELECT count(*) FROM `+table+` WHERE document_id = $1`, d.ID); n != 0 {
			t.Fatalf("%s left: %d", table, n)
		}
	}
	if n := f.count(`SELECT count(*) FROM kb.links WHERE source_id = $1 OR target_id = $1`, d.ID); n != 0 {
		t.Fatalf("links left: %d", n)
	}
	// Running again finds nothing.
	if res, err := f.svc.PurgeExpired(ctx); err != nil || res.Documents != 0 {
		t.Fatalf("second purge: %+v %v", res, err)
	}
	// Purging now from one's own trash.
	e := f.doc(f.owner, "Now", "x")
	isErr(t, f.svc.PurgeFromTrash(ctx, me, e.ID, ""), ErrNotFound, "purge outside the trash")
	if _, err := f.svc.TrashDocument(ctx, me, e.ID, ""); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.PurgeFromTrash(ctx, me, e.ID, ""); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT count(*) FROM kb.documents WHERE id = $1`, e.ID); n != 0 {
		t.Fatal("not purged")
	}
}

// A purge cut short leaves whole batches; the next run finishes the rest.
func TestPurgeResumesAfterInterruption(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	total := purgeBatch + 30
	f.exec(`INSERT INTO kb.documents (id, tenant_id, owner_id, scope, title, kind, lang, deleted_at)
		SELECT gen_random_uuid(), $1, $2, 'personal', 'old ' || i, 'note', 'vi', $3 FROM generate_series(1, $4) i`,
		tenant, f.owner, f.clock.Add(-40*day), total)
	f.exec(`INSERT INTO kb.versions (id, document_id, version, markdown, author_id, via, content_hash)
		SELECT gen_random_uuid(), id, 1, 'x', $1, 'editor', $2 FROM kb.documents`, f.owner, contentHash("x"))
	kept := f.doc(f.owner, "Kept", "x")
	if _, err := f.svc.TrashDocument(ctx, me, kept.ID, ""); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { purgeHook = func(int) error { return nil } })
	purgeHook = func(int) error { return errors.New("cut") }
	res, err := f.svc.PurgeExpired(ctx)
	if err == nil || res.Documents != purgeBatch {
		t.Fatalf("interrupted: %+v %v", res, err)
	}
	purgeHook = func(int) error { return nil }
	res, err = f.svc.PurgeExpired(ctx)
	if err != nil || res.Documents != total-purgeBatch {
		t.Fatalf("resumed: %+v %v", res, err)
	}
	if n := f.count(`SELECT count(*) FROM kb.documents`); n != 1 {
		t.Fatalf("documents left: %d", n)
	}
	if n := f.count(`SELECT count(*) FROM kb.versions`); n != 1 {
		t.Fatalf("versions left: %d", n)
	}
}

func TestPurgeDropsExpiredUndosAndOperations(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	d := f.doc(f.owner, "Memory topic", "- fact")
	f.exec(`INSERT INTO kb.memory_undos (token_hash, user_id, document_id, action, written_version, line, expires_at)
		VALUES ($1, $2, $3, 'created', 1, '- fact', $4), ($5, $2, $3, 'appended', 1, '- other', $6)`,
		contentHash("a"), f.owner, d.ID, f.clock.Add(-time.Hour), contentHash("b"), f.clock.Add(time.Hour))
	if _, err := f.svc.CreateDocument(ctx, Viewer{f.owner}, NewDocument{Title: "x", Kind: "note", Lang: "vi"}, "op-old"); err != nil {
		t.Fatal(err)
	}
	f.exec(`UPDATE kb.operations SET created_at = $1`, f.clock.Add(-31*day))
	res, err := f.svc.PurgeExpired(ctx)
	if err != nil || res.Undos != 1 || res.Operations != 1 {
		t.Fatalf("purge: %+v %v", res, err)
	}
}

func TestWikilinksAndBacklinks(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me, other := Viewer{f.owner}, Viewer{f.other}
	public := f.doc(f.owner, "Người đẹp Đà Nẵng", "x")
	f.publish(public.ID)
	secret := f.doc(f.owner, "Kế hoạch bí mật", "x")
	strangers := f.doc(f.other, "Riêng của người khác", "x")
	theirsPublic := f.doc(f.other, "Công khai của người khác", "x")
	f.publish(theirsPublic.ID)

	src := f.doc(f.owner, "Nguồn", "[[người đẹp đà nẵng]] [[Kế hoạch bí mật|xem]] [[Riêng của người khác]] [[Công khai của người khác]] [["+secret.ID+"]] [[Chưa có]]\n```\n[[Trong code]]\n```")
	f.publish(src.ID)

	l, err := f.svc.DocumentLinks(ctx, me, src.ID)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, r := range l.Outgoing {
		got[r.Title] = r.DocumentID
	}
	want := map[string]string{
		"Người đẹp Đà Nẵng":        public.ID,
		"Kế hoạch bí mật":          secret.ID,
		"Riêng của người khác":     "", // the owner cannot read it: no link
		"Công khai của người khác": theirsPublic.ID,
		"Chưa có":                  "",
	}
	for title, id := range want {
		if gotID, ok := got[title]; !ok || gotID != id {
			t.Errorf("owner sees %q -> %q (present %t), want %q", title, gotID, ok, id)
		}
	}
	if _, ok := got["Trong code"]; ok {
		t.Error("a link inside code was kept")
	}
	if n := f.count(`SELECT count(*) FROM kb.links WHERE source_id = $1 AND target_id = $2`, src.ID, strangers.ID); n != 0 {
		t.Fatal("a link reached a document its owner cannot read")
	}

	// Another reader of the public source: links to what they cannot read
	// keep the written title only, never the document or its own title.
	l, err = f.svc.DocumentLinks(ctx, other, src.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range l.Outgoing {
		if r.DocumentID == secret.ID || r.Title == secret.Title && r.DocumentID != "" {
			t.Fatalf("leaked the private target: %+v", r)
		}
	}
	// The uuid link to the private document shows as its written uuid only.
	for _, r := range l.Outgoing {
		if r.Title == secret.ID && r.DocumentID != "" {
			t.Fatalf("uuid link leaked: %+v", r)
		}
	}

	// Backlinks: only from documents the viewer may read.
	privSrc := f.doc(f.owner, "Nháp riêng", "[[Người đẹp Đà Nẵng]]")
	bl, err := f.svc.DocumentLinks(ctx, other, public.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range bl.Backlinks {
		if r.DocumentID == privSrc.ID || r.Title == privSrc.Title {
			t.Fatalf("backlink from a private document leaked: %+v", r)
		}
	}
	if len(bl.Backlinks) != 1 || bl.Backlinks[0].DocumentID != src.ID {
		t.Fatalf("other's backlinks: %+v", bl.Backlinks)
	}
	bl, err = f.svc.DocumentLinks(ctx, me, public.ID)
	if err != nil || len(bl.Backlinks) != 2 {
		t.Fatalf("owner's backlinks: %+v %v", bl.Backlinks, err)
	}
	// A guest reads like the other user.
	if bl, err := f.svc.DocumentLinks(ctx, Guest, public.ID); err != nil || len(bl.Backlinks) != 1 {
		t.Fatalf("guest backlinks: %+v %v", bl, err)
	}
	// Purging the target removes the links to it.
	if _, err := f.svc.TrashDocument(ctx, me, public.ID, ""); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.PurgeFromTrash(ctx, me, public.ID, ""); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT count(*) FROM kb.links WHERE target_id = $1`, public.ID); n != 0 {
		t.Fatalf("links to a purged document: %d", n)
	}
}

func TestLinkedTitles(t *testing.T) {
	got := linkedTitles("a [[One]] [[Two|label]] [[One]]\n~~~\n[[Fenced]]\n~~~\n[[ Three ]] [[]] [[x\ny]]")
	want := []string{"One", "Two", "Three"}
	if len(got) != len(want) {
		t.Fatalf("got %q", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("got %q", got)
		}
	}
}
