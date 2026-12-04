package kb

import (
	"context"
	"strings"
	"testing"
)

// An analysis goes into a collection named after the board, made once; an
// analysis run again is a new version of the same document; a collection
// of that name hidden from AI is not written into.
func TestSaveMetricsAnalysis(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	// Writes closed (Chat only reads): no document, no error.
	f.to(StateLegacy, StateFrozen, StateChatRead)
	if id, err := f.svc.SaveMetricsAnalysis(ctx, f.owner, "Doanh số thử", "T2", "z", ""); err != nil || id != "" {
		t.Fatalf("closed: %q %v", id, err)
	}
	f.to(StateChat)
	me := Viewer{f.owner}
	hidden, err := f.svc.CreateCollection(ctx, me, NewCollection{Name: "Doanh số thử"}, "")
	if err != nil {
		t.Fatal(err)
	}
	f.exec(`UPDATE kb.collections SET hidden_from_ai = true WHERE id = $1`, hidden.ID)

	id, err := f.svc.SaveMetricsAnalysis(ctx, f.owner, "Doanh số thử", "Doanh số thử · Tháng 11/2026", "Tăng 12,5% so với tháng trước.", "")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := f.svc.GetDocument(ctx, me, id)
	if err != nil || doc.CollectionID == "" || doc.CollectionID == hidden.ID || doc.Version != 1 {
		t.Fatalf("first: %+v %v", doc.Document, err)
	}
	again, err := f.svc.SaveMetricsAnalysis(ctx, f.owner, "Doanh số thử", "Doanh số thử · Tháng 11/2026", "Tăng 13,25% so với tháng trước.", id)
	if err != nil || again != id {
		t.Fatalf("again: %s %v", again, err)
	}
	if doc, err = f.svc.GetDocument(ctx, me, id); err != nil || doc.Version != 2 || doc.Markdown != "Tăng 13,25% so với tháng trước." {
		t.Fatalf("new version: %+v %v", doc.Document, err)
	}
	other, err := f.svc.SaveMetricsAnalysis(ctx, f.owner, "Doanh số thử", "Doanh số thử · Tháng 10/2026", "Giảm 2%.", "")
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.svc.GetDocument(ctx, me, other)
	if err != nil || second.CollectionID != doc.CollectionID {
		t.Fatalf("same collection: %+v %v", second.Document, err)
	}
	if n := f.count(`SELECT count(*) FROM kb.collections WHERE owner_id = $1`, f.owner); n != 2 {
		t.Fatalf("%d collections", n)
	}
	// Another account's document id is never written: a new document of the owner.
	theirs := f.doc(f.other, "Của người khác", "x")
	mine, err := f.svc.SaveMetricsAnalysis(ctx, f.owner, "Doanh số thử", "T", "y", theirs.ID)
	if err != nil || mine == theirs.ID {
		t.Fatalf("their doc: %s %v", mine, err)
	}

	// A secret in the text: refused the same way.
	if id, err := f.svc.SaveMetricsAnalysis(ctx, f.owner, "Doanh số thử", "T3", "khoá "+"ghp_"+strings.Repeat("a", 36), ""); err != nil || id != "" {
		t.Fatalf("secret: %q %v", id, err)
	}
}
