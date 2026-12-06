package kb

import (
	"context"
	"errors"
	"testing"
)

// A collection goes only once it is empty: a sub-collection or a document
// outside the trash keeps it; a document in the trash does not, and comes
// back at the top level when restored. Nobody deletes another's collection,
// and the memory collection never goes. Documents a deleted collection hid
// from AI stay hidden.
func TestDeleteCollection(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	parent, err := f.svc.CreateCollection(ctx, me, NewCollection{Name: "Cũ"}, "")
	if err != nil {
		t.Fatal(err)
	}
	child, err := f.svc.CreateCollection(ctx, me, NewCollection{Name: "Con", ParentID: parent.ID}, "")
	if err != nil {
		t.Fatal(err)
	}
	doc := f.doc(f.owner, "Bài", "x")
	if _, err := f.svc.MoveDocument(ctx, me, doc.ID, Placement{CollectionID: child.ID}, ""); err != nil {
		t.Fatal(err)
	}

	if err := f.svc.DeleteCollection(ctx, me, parent.ID, ""); !errors.Is(err, ErrNotEmpty) {
		t.Fatalf("with a sub-collection: %v, want ErrNotEmpty", err)
	}
	if err := f.svc.DeleteCollection(ctx, me, child.ID, ""); !errors.Is(err, ErrNotEmpty) {
		t.Fatalf("with a document: %v, want ErrNotEmpty", err)
	}
	if err := f.svc.DeleteCollection(ctx, Viewer{f.other}, parent.ID, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("by another user: %v, want ErrNotFound", err)
	}

	if _, err := f.svc.TrashDocument(ctx, me, doc.ID, ""); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.DeleteCollection(ctx, me, child.ID, ""); err != nil {
		t.Fatalf("child with only a trashed document: %v", err)
	}
	if err := f.svc.DeleteCollection(ctx, me, parent.ID, ""); err != nil {
		t.Fatalf("emptied parent: %v", err)
	}
	cols, err := f.svc.ListCollections(ctx, me)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range cols {
		if c.ID == parent.ID || c.ID == child.ID {
			t.Fatalf("collection %s still listed", c.Name)
		}
	}
	restored, err := f.svc.RestoreFromTrash(ctx, me, doc.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	if restored.CollectionID != "" {
		t.Fatalf("restored into %q, want the top level", restored.CollectionID)
	}

	// A trashed document of a collection hidden from AI stays hidden from
	// AI once the collection is gone and it is restored.
	secret, err := f.svc.CreateCollection(ctx, me, NewCollection{Name: "Riêng"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.SetCollectionHiddenFromAI(ctx, me, secret.ID, true, ""); err != nil {
		t.Fatal(err)
	}
	kept := f.doc(f.owner, "Kín", "x")
	if _, err := f.svc.MoveDocument(ctx, me, kept.ID, Placement{CollectionID: secret.ID}, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.TrashDocument(ctx, me, kept.ID, ""); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.DeleteCollection(ctx, me, secret.ID, ""); err != nil {
		t.Fatal(err)
	}
	back, err := f.svc.RestoreFromTrash(ctx, me, kept.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	if !back.HiddenFromAI {
		t.Fatal("a document of a hidden collection came back readable by AI")
	}

	memory := f.memoryCollection(f.owner)
	if err := f.svc.DeleteCollection(ctx, me, memory, ""); !errors.Is(err, ErrForbidden) {
		t.Fatalf("memory collection: %v, want ErrForbidden", err)
	}
}
