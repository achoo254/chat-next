package kb

import (
	"context"
	"errors"
	"testing"
)

// Who reads what: the owner reads their own documents, anyone (a guest
// too) reads public ones, nobody else reads private ones, an operator of
// the chat is nobody special, a document in the trash is gone for everyone
// but its owner's trash, and an account being deleted neither reads nor is
// read.
func TestReadPermissions(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	private := f.doc(f.owner, "Private", "secret [[Public]]")
	public := f.doc(f.owner, "Public", "open")
	f.publish(public.ID)
	trashedDoc := f.doc(f.owner, "Trashed", "gone")
	f.publish(trashedDoc.ID)
	if _, err := f.svc.TrashDocument(ctx, Viewer{f.owner}, trashedDoc.ID, ""); err != nil {
		t.Fatal(err)
	}
	ofGone := f.doc(f.gone, "Of a deleted account", "x")
	f.publish(ofGone.ID)
	f.deleteAccount(f.gone)

	viewers := map[string]Viewer{
		"owner": {f.owner}, "other": {f.other}, "operator": {f.operator}, "guest": Guest, "deleted account": {f.gone},
	}
	docs := map[string]string{"private": private.ID, "public": public.ID, "trashed": trashedDoc.ID, "of deleted account": ofGone.ID}
	want := map[string]map[string]error{
		"owner":           {"private": nil, "public": nil, "trashed": ErrNotFound, "of deleted account": ErrNotFound},
		"other":           {"private": ErrNotFound, "public": nil, "trashed": ErrNotFound, "of deleted account": ErrNotFound},
		"operator":        {"private": ErrNotFound, "public": nil, "trashed": ErrNotFound, "of deleted account": ErrNotFound},
		"guest":           {"private": ErrNotFound, "public": nil, "trashed": ErrNotFound, "of deleted account": ErrNotFound},
		"deleted account": {"private": ErrForbidden, "public": ErrForbidden, "trashed": ErrForbidden, "of deleted account": ErrForbidden},
	}
	for vn, v := range viewers {
		for dn, id := range docs {
			w := want[vn][dn]
			_, err := f.svc.GetDocument(ctx, v, id)
			check := func(what string, err error) {
				t.Helper()
				if w == nil && err != nil || w != nil && !errors.Is(err, w) {
					t.Errorf("%s %s %s: got %v, want %v", vn, what, dn, err, w)
				}
			}
			check("get", err)
			_, err = f.svc.ListVersions(ctx, v, id)
			check("versions", err)
			_, err = f.svc.GetVersion(ctx, v, id, 1)
			check("version 1", err)
			_, err = f.svc.DocumentLinks(ctx, v, id)
			check("links", err)
		}
	}

	// Lists are the viewer's own only.
	mine, err := f.svc.ListMyDocuments(ctx, Viewer{f.owner}, "")
	if err != nil || len(mine) != 2 {
		t.Fatalf("owner's list: %d %v", len(mine), err)
	}
	theirs, err := f.svc.ListMyDocuments(ctx, Viewer{f.operator}, "")
	if err != nil || len(theirs) != 0 {
		t.Fatalf("operator's list: %d %v", len(theirs), err)
	}
	trash, err := f.svc.ListTrash(ctx, Viewer{f.owner})
	if err != nil || len(trash) != 1 || trash[0].ID != trashedDoc.ID {
		t.Fatalf("owner's trash: %v %v", trash, err)
	}
	if trash, err := f.svc.ListTrash(ctx, Viewer{f.other}); err != nil || len(trash) != 0 {
		t.Fatalf("other's trash: %v %v", trash, err)
	}
	_, err = f.svc.ListMyDocuments(ctx, Guest, "")
	isErr(t, err, ErrForbidden, "guest list")

	// Earlier versions stay with the owner.
	if _, err := f.svc.EditDocument(ctx, Viewer{f.owner}, public.ID, Edit{BaseVersion: 1, Title: "Public", Markdown: "open v2"}, ""); err != nil {
		t.Fatal(err)
	}
	vs, err := f.svc.ListVersions(ctx, Viewer{f.other}, public.ID)
	if err != nil || len(vs) != 1 || vs[0].Version != 2 {
		t.Fatalf("other's history: %v %v", vs, err)
	}
	_, err = f.svc.GetVersion(ctx, Viewer{f.other}, public.ID, 1)
	isErr(t, err, ErrNotFound, "other reads version 1")
	if vs, err := f.svc.ListVersions(ctx, Viewer{f.owner}, public.ID); err != nil || len(vs) != 2 {
		t.Fatalf("owner's history: %v %v", vs, err)
	}
}

// Who writes what: only the owner, never someone who may only read (an
// operator included), never a guest or a deleted account; and a document
// one may not read reads as missing.
func TestWritePermissions(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	private := f.doc(f.owner, "Private", "x")
	public := f.doc(f.owner, "Public", "x")
	f.publish(public.ID)
	f.deleteAccount(f.gone)

	writes := map[string]func(v Viewer, id string) error{
		"edit": func(v Viewer, id string) error {
			_, err := f.svc.EditDocument(ctx, v, id, Edit{BaseVersion: 1, Title: "T", Markdown: "y"}, "")
			return err
		},
		"move": func(v Viewer, id string) error {
			_, err := f.svc.MoveDocument(ctx, v, id, Placement{SortOrder: 3}, "")
			return err
		},
		"scope": func(v Viewer, id string) error {
			_, err := f.svc.SetScope(ctx, v, id, ScopeLibrary, "")
			return err
		},
		"tags": func(v Viewer, id string) error {
			_, err := f.svc.SetTags(ctx, v, id, []string{"a"}, "")
			return err
		},
		"restore version": func(v Viewer, id string) error {
			_, err := f.svc.RestoreVersion(ctx, v, id, 1, 1, "")
			return err
		},
		"trash": func(v Viewer, id string) error {
			_, err := f.svc.TrashDocument(ctx, v, id, "")
			return err
		},
	}
	for name, w := range writes {
		for vn, c := range map[string]struct {
			v       Viewer
			private error
			public  error
		}{
			"other":           {Viewer{f.other}, ErrNotFound, ErrForbidden},
			"operator":        {Viewer{f.operator}, ErrNotFound, ErrForbidden},
			"guest":           {Guest, ErrForbidden, ErrForbidden},
			"deleted account": {Viewer{f.gone}, ErrForbidden, ErrForbidden},
		} {
			isErr(t, w(c.v, private.ID), c.private, vn+" "+name+" private")
			isErr(t, w(c.v, public.ID), c.public, vn+" "+name+" public")
		}
		isErr(t, w(Viewer{f.owner}, "not-a-uuid"), ErrNotFound, "owner "+name+" bad id")
		isErr(t, w(Viewer{f.owner}, newUUID()), ErrNotFound, "owner "+name+" missing")
	}
	// Nothing changed.
	if n := f.count(`SELECT count(*) FROM kb.versions`); n != 2 {
		t.Fatalf("versions: %d", n)
	}
	// Pins: a readable document only; a deleted account none.
	isErr(t, f.svc.SetPinned(ctx, Viewer{f.other}, private.ID, true, ""), ErrNotFound, "other pins private")
	if err := f.svc.SetPinned(ctx, Viewer{f.other}, public.ID, true, ""); err != nil {
		t.Fatal(err)
	}
	isErr(t, f.svc.SetPinned(ctx, Viewer{f.gone}, public.ID, true, ""), ErrForbidden, "deleted account pins")
	isErr(t, f.svc.SetPinned(ctx, Guest, public.ID, true, ""), ErrForbidden, "guest pins")
	// The owner moves it to the trash: the other user's pin no longer shows.
	if _, err := f.svc.TrashDocument(ctx, Viewer{f.owner}, public.ID, ""); err != nil {
		t.Fatal(err)
	}
	if pins, err := f.svc.ListPins(ctx, Viewer{f.other}); err != nil || len(pins) != 0 {
		t.Fatalf("pins of a trashed document: %v %v", pins, err)
	}
	// Someone else's trash reads as nothing there.
	_, err := f.svc.RestoreFromTrash(ctx, Viewer{f.other}, public.ID, "")
	isErr(t, err, ErrNotFound, "other restores from trash")
	isErr(t, f.svc.PurgeFromTrash(ctx, Viewer{f.operator}, public.ID, ""), ErrNotFound, "operator purges")
	// Collections: only one's own.
	c, err := f.svc.CreateCollection(ctx, Viewer{f.owner}, NewCollection{Name: "Mine"}, "")
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.svc.MoveDocument(ctx, Viewer{f.other}, f.doc(f.other, "Theirs", "x").ID, Placement{CollectionID: c.ID}, "")
	isErr(t, err, ErrNotFound, "move into another's collection")
	_, err = f.svc.CreateCollection(ctx, Viewer{f.other}, NewCollection{Name: "Sub", ParentID: c.ID}, "")
	isErr(t, err, ErrNotFound, "collection under another's")
	if cs, err := f.svc.ListCollections(ctx, Viewer{f.other}); err != nil || len(cs) != 0 {
		t.Fatalf("other's collections: %v %v", cs, err)
	}
}
