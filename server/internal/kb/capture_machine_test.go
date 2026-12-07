package kb

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
)

// A capture carries its topic tags and the Advisor's classification.
func TestCaptureTagsAndClassification(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	in := capture("Ceph đầy OSD")
	in.Tags = []string{" Hạ tầng / Ceph/ ", "hạ tầng/ceph"}
	in.Class = &AdvisorClass{Classification: ClassConfidential, Meta: &ClassificationMeta{Verdict: VerdictFallback}}
	d, err := f.svc.Capture(ctx, Viewer{f.owner}, in, "op-cap-tags")
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(d.Tags, []string{"Hạ tầng/Ceph"}) || d.Classification != ClassConfidential || d.ClassificationBy != ClassifiedByAdvisor {
		t.Fatalf("captured %+v", d)
	}
	bad := capture("Bài")
	bad.Class = &AdvisorClass{Classification: ClassNormal, Meta: &ClassificationMeta{Verdict: "maybe"}}
	if _, err := f.svc.Capture(ctx, Viewer{f.owner}, bad, ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bad verdict: %v", err)
	}
}

// The machine writes a new AI-made version of a document a person wrote,
// replaces its tags, and a retry of the same op_id writes nothing more;
// shared documents and text adding a secret are refused.
func TestCaptureUpdate(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	d := f.doc(f.owner, "Ceph", "Ghi chép tay.")
	change := CaptureChange{Markdown: ptr("Ghi chép tay.\n\nThêm từ phiên."), Tags: []string{"Hạ tầng/Ceph"}, AIModel: "claude-opus-5-5", Confidence: ptr(0.9)}
	got, err := f.svc.CaptureUpdate(ctx, me, d.ID, change, "op-upd-1")
	if err != nil || got.Version != 2 || !slices.Equal(got.Tags, []string{"Hạ tầng/Ceph"}) || got.AIModel != "claude-opus-5-5" {
		t.Fatalf("updated %+v %v", got, err)
	}
	if n := f.count(`SELECT count(*) FROM kb.versions WHERE document_id = $1 AND version = 2 AND ai_made`, d.ID); n != 1 {
		t.Fatal("the new version is not AI-made")
	}
	if again, err := f.svc.CaptureUpdate(ctx, me, d.ID, change, "op-upd-1"); err != nil || again.Version != 2 {
		t.Fatalf("retry %+v %v", again, err)
	}
	if n := f.count(`SELECT count(*) FROM kb.versions WHERE document_id = $1`, d.ID); n != 2 {
		t.Fatalf("%d versions after a retry", n)
	}
	// A title alone keeps the text.
	if got, err := f.svc.CaptureUpdate(ctx, me, d.ID, CaptureChange{Title: ptr("Ceph vận hành")}, "op-upd-2"); err != nil || got.Title != "Ceph vận hành" || got.Version != 3 {
		t.Fatalf("title %+v %v", got, err)
	}

	isErr(t, func() error { _, err := f.svc.CaptureUpdate(ctx, me, d.ID, change, ""); return err }(), ErrInvalid, "no op_id")
	isErr(t, func() error { _, err := f.svc.CaptureUpdate(ctx, me, d.ID, CaptureChange{}, "op-upd-3"); return err }(), ErrInvalid, "nothing to change")
	secret := CaptureChange{Markdown: ptr("token ghp_" + strings.Repeat("a", 36))}
	isErr(t, func() error { _, err := f.svc.CaptureUpdate(ctx, me, d.ID, secret, "op-upd-4"); return err }(), ErrSecret, "secret")
	f.publish(d.ID)
	isErr(t, func() error {
		_, err := f.svc.CaptureUpdate(ctx, me, d.ID, CaptureChange{Title: ptr("Khác")}, "op-upd-5")
		return err
	}(), ErrShared, "shared")
	hidden := f.doc(f.owner, "Ẩn", "x")
	f.exec(`UPDATE kb.documents SET hidden_from_ai = true WHERE id = $1`, hidden.ID)
	isErr(t, func() error {
		_, err := f.svc.CaptureUpdate(ctx, me, hidden.ID, CaptureChange{Title: ptr("Khác")}, "op-upd-6")
		return err
	}(), ErrNotFound, "hidden from AI")
}

// The machine trashes a duplicate with its reason and the document kept,
// restorable; a shared one is refused, and a restore clears the reason.
func TestCaptureTrash(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	kept := f.doc(f.owner, "Ceph", "Bài giữ.")
	dup := f.doc(f.owner, "Ceph (trùng)", "Bài trùng.")
	isErr(t, func() error { _, err := f.svc.CaptureTrash(ctx, me, dup.ID, "gộp", dup.ID, "op-tr-0"); return err }(), ErrInvalid, "kept itself")
	before := len(f.events())
	got, err := f.svc.CaptureTrash(ctx, me, dup.ID, "Gộp vào bài giữ", kept.ID, "op-tr-1")
	if err != nil || got.DeletedAt == nil {
		t.Fatalf("trashed %+v %v", got, err)
	}
	if evs := f.events(); len(evs) != before+1 || evs[len(evs)-1].Kind != EventTrash {
		t.Fatalf("events %+v", evs[before:])
	}
	if n := f.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND trash_reason = 'Gộp vào bài giữ' AND trash_kept_id = $2`, dup.ID, kept.ID); n != 1 {
		t.Fatal("reason and kept document not kept")
	}
	if again, err := f.svc.CaptureTrash(ctx, me, dup.ID, "Gộp vào bài giữ", kept.ID, "op-tr-1"); err != nil || again.ID != dup.ID {
		t.Fatalf("retry %v", err)
	}
	if _, err := f.svc.RestoreFromTrash(ctx, me, dup.ID, ""); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND trash_reason IS NULL AND trash_kept_id IS NULL`, dup.ID); n != 1 {
		t.Fatal("restore kept the trash reason")
	}
	f.publish(kept.ID)
	isErr(t, func() error { _, err := f.svc.CaptureTrash(ctx, me, kept.ID, "rỗng", "", "op-tr-2"); return err }(), ErrShared, "shared")
	isErr(t, func() error { _, err := f.svc.CaptureTrash(ctx, me, dup.ID, " ", "", "op-tr-3"); return err }(), ErrInvalid, "no reason")
}

// The Advisor's classification is kept unless the owner chose one by hand:
// then it is skipped, not refused.
func TestCaptureClassifyOwnerSet(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	d := f.doc(f.owner, "Bài", "x")
	res, err := f.svc.CaptureClassify(ctx, me, d.ID, AdvisorClass{Classification: ClassPublic}, "op-cl-1")
	if err != nil || !res.Applied || res.Document.Classification != ClassPublic {
		t.Fatalf("classified %+v %v", res, err)
	}
	if _, err := f.svc.SetClassification(ctx, me, d.ID, ClassNormal, ""); err != nil {
		t.Fatal(err)
	}
	res, err = f.svc.CaptureClassify(ctx, me, d.ID, AdvisorClass{Classification: ClassConfidential}, "op-cl-2")
	if err != nil || res.Applied || res.Reason != ClassifySkipOwnerSet || res.Document.Classification != ClassNormal {
		t.Fatalf("over the owner's choice %+v %v", res, err)
	}
	if n := f.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND classification = 'normal' AND classification_by = 'owner'`, d.ID); n != 1 {
		t.Fatal("the owner's choice changed")
	}
}

// Updates, trashings and classifications share a cap of their own per
// owner in 24 hours, apart from captures.
func TestMachineChangeCap(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	d := f.doc(f.owner, "Bài", "x")
	f.exec(`INSERT INTO kb.operations (user_id, op_id, kind, request_hash, result)
		SELECT $1, 'seed-' || i, 'capture_classify', decode(repeat('00', 32), 'hex'), '{}'::jsonb FROM generate_series(1, $2) i`,
		f.owner, MaxMachineChangesPerDay)
	isErr(t, func() error {
		_, err := f.svc.CaptureClassify(ctx, me, d.ID, AdvisorClass{Classification: ClassNormal}, "op-cap-over")
		return err
	}(), ErrCaptureCap, "past the cap")
	// Captures keep their own cap.
	if _, err := f.svc.Capture(ctx, me, capture("Bài mới"), "op-new"); err != nil {
		t.Fatalf("capture under its own cap: %v", err)
	}
	// Another owner has a cap of their own.
	other := f.doc(f.other, "Bài", "x")
	if _, err := f.svc.CaptureClassify(ctx, Viewer{f.other}, other.ID, AdvisorClass{Classification: ClassNormal}, "op-other"); err != nil {
		t.Fatalf("other owner: %v", err)
	}
	// A day later the window has moved.
	f.exec(`UPDATE kb.operations SET created_at = now() - interval '25 hours' WHERE user_id = $1`, f.owner)
	if _, err := f.svc.CaptureClassify(ctx, me, d.ID, AdvisorClass{Classification: ClassNormal}, "op-cap-later"); err != nil {
		t.Fatalf("a day later: %v", err)
	}
}

// The machine lists the owner's documents AI may read, outside the trash
// and the memory, by page; unclassified only those never classified.
func TestCaptureListAndTopicArt(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	a := f.doc(f.owner, "A", "  Dòng   một\n\nDòng hai "+strings.Repeat("x", 400))
	b := f.doc(f.owner, "B", "b")
	hidden := f.doc(f.owner, "Ẩn", "h")
	f.exec(`UPDATE kb.documents SET hidden_from_ai = true WHERE id = $1`, hidden.ID)
	gone := f.doc(f.owner, "Rác", "r")
	if _, err := f.svc.TrashDocument(ctx, me, gone.ID, ""); err != nil {
		t.Fatal(err)
	}
	f.doc(f.other, "Của người khác", "o")
	if _, err := f.svc.SetClassification(ctx, me, b.ID, ClassNormal, ""); err != nil {
		t.Fatal(err)
	}
	page, err := f.svc.CaptureList(ctx, me, AIPathMCP, 0, 1, false)
	if err != nil || len(page.Documents) != 1 || page.NextOffset != 1 {
		t.Fatalf("first page %+v %v", page, err)
	}
	page2, err := f.svc.CaptureList(ctx, me, AIPathMCP, 1, 100, false)
	if err != nil || len(page2.Documents) != 1 || page2.NextOffset != 0 {
		t.Fatalf("second page %+v %v", page2, err)
	}
	un, err := f.svc.CaptureList(ctx, me, AIPathMCP, 0, 100, true)
	if err != nil || len(un.Documents) != 1 || un.Documents[0].ID != a.ID {
		t.Fatalf("unclassified %+v %v", un, err)
	}
	// The Advisor's fallback is still to weigh: listed again, with its weighing.
	fallback := f.doc(f.owner, "Chưa cân được", "f")
	if _, err := f.svc.CaptureClassify(ctx, me, fallback.ID, AdvisorClass{Classification: ClassConfidential,
		Meta: &ClassificationMeta{Verdict: VerdictFallback}}, "op-fb"); err != nil {
		t.Fatal(err)
	}
	if again, err := f.svc.CaptureList(ctx, me, AIPathMCP, 0, 100, true); err != nil || len(again.Documents) != 2 ||
		!slices.ContainsFunc(again.Documents, func(it CaptureListItem) bool {
			return it.ID == fallback.ID && it.ClassificationMeta != nil && it.ClassificationMeta.Verdict == VerdictFallback
		}) {
		t.Fatalf("fallback not listed %+v %v", again, err)
	}
	if ex := un.Documents[0].Excerpt; !strings.HasPrefix(ex, "Dòng một Dòng hai x") || len([]rune(ex)) > CaptureExcerptMax {
		t.Fatalf("excerpt %q", ex)
	}
	isErr(t, func() error { _, err := f.svc.CaptureList(ctx, me, AIPathMCP, 0, 101, false); return err }(), ErrInvalid, "limit")
	// A shared document is listed as shared, so the machine leaves it alone.
	if all, err := f.svc.CaptureList(ctx, me, AIPathMCP, 0, 100, false); err != nil || slices.ContainsFunc(all.Documents, func(it CaptureListItem) bool { return it.Shared }) {
		t.Fatalf("shared before publishing %+v %v", all, err)
	}
	f.publish(a.ID)
	if all, err := f.svc.CaptureList(ctx, me, AIPathMCP, 0, 100, false); err != nil ||
		!slices.ContainsFunc(all.Documents, func(it CaptureListItem) bool { return it.ID == a.ID && it.Shared }) {
		t.Fatalf("published not shared %+v %v", all, err)
	}

	art, err := f.svc.SetTopicArt(ctx, me, " Hạ  tầng ", "networking")
	if err != nil || len(art) != 1 || art[0] != (TopicArt{Branch: "Hạ tầng", Crystal: "networking"}) {
		t.Fatalf("topic art %+v %v", art, err)
	}
	if art, err = f.svc.SetTopicArt(ctx, me, "Hạ tầng", "linux"); err != nil || len(art) != 1 || art[0].Crystal != "linux" {
		t.Fatalf("replaced %+v %v", art, err)
	}
	isErr(t, func() error { _, err := f.svc.SetTopicArt(ctx, me, "Hạ tầng/Ceph", "linux"); return err }(), ErrInvalid, "a path")
	isErr(t, func() error { _, err := f.svc.SetTopicArt(ctx, me, "Khác", "diamond"); return err }(), ErrInvalid, "crystal")
	if list, err := f.svc.ListTopicArt(ctx, Viewer{f.other}); err != nil || len(list) != 0 {
		t.Fatalf("another owner sees %+v %v", list, err)
	}
	// The crystals go with the account.
	f.deleteAccount(f.owner)
	if _, err := f.svc.DeleteAccount(ctx, f.owner); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT count(*) FROM kb.topic_art WHERE owner_id = $1`, f.owner); n != 0 {
		t.Fatalf("%d crystals left", n)
	}
}

func TestNormalizeTagPaths(t *testing.T) {
	got, err := normalizeTags([]string{"Hạ tầng / Ceph/", " / ", "a//b", "Hạ  tầng/ceph", "repo:github.com/o/n", "Mạng"})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"Hạ tầng/Ceph", "Mạng", "a/b", "repo:github.com/o/n"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %q, want %q", got, want)
	}
	if _, err := normalizeTags([]string{strings.Repeat("a", 40) + "/" + strings.Repeat("b", 40)}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("too long: %v", err)
	}
}
