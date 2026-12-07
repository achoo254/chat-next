package kb

import (
	"context"
	"errors"
	"testing"
)

// A confidential document is read by its owner alone: it is never
// published and never gets a share link.
func TestConfidentialIsNeverShared(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	d := f.doc(f.owner, "Sự cố", "Ghi chép.")
	if d.Classification != ClassNormal || d.ClassificationBy != "" {
		t.Fatalf("a new document is %q by %q", d.Classification, d.ClassificationBy)
	}
	got, err := f.svc.SetClassification(ctx, me, d.ID, ClassConfidential, "op-class-1")
	if err != nil || got.Classification != ClassConfidential || got.ClassificationBy != ClassifiedByOwner {
		t.Fatalf("classified %+v %v", got, err)
	}
	if _, err := f.svc.SetPublication(ctx, me, d.ID, true, false, ""); !errors.Is(err, ErrConfidential) {
		t.Fatalf("publish: %v, want ErrConfidential", err)
	}
	if _, _, err := f.svc.CreateShareLink(ctx, me, d.ID, ShareNever); !errors.Is(err, ErrConfidential) {
		t.Fatalf("share link: %v, want ErrConfidential", err)
	}
	// Taking it back stays allowed.
	if _, err := f.svc.SetPublication(ctx, me, d.ID, false, false, ""); err != nil {
		t.Fatalf("unpublish: %v", err)
	}
	if n := f.count(`SELECT count(*) FROM kb.share_links WHERE document_id = $1`, d.ID); n != 0 {
		t.Fatalf("%d links made", n)
	}
	// The database refuses a confidential public document too.
	if _, err := f.st.Pool().Exec(ctx, `UPDATE kb.documents SET is_public = true WHERE id = $1`, d.ID); err == nil {
		t.Fatal("a confidential document was made public in the database")
	}
	// Only the owner classifies, and only to a known classification.
	if _, err := f.svc.SetClassification(ctx, Viewer{f.other}, d.ID, ClassNormal, ""); err == nil {
		t.Fatal("another user classified it")
	}
	if _, err := f.svc.SetClassification(ctx, me, d.ID, "top-secret", ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("unknown classification: %v", err)
	}
}

// Raising a shared document to confidential, by the owner or by the
// Advisor through the machine, unpublishes it and revokes every live link
// in the same change, logged as an unpublish; a private one logs nothing.
func TestRaisingToConfidentialRevokesSharing(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}

	shared := f.doc(f.owner, "Công khai", "Bài.")
	if _, err := f.svc.SetPublication(ctx, me, shared.ID, true, true, ""); err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.svc.CreateShareLink(ctx, me, shared.ID, Share7Days); err != nil {
		t.Fatal(err)
	}
	before := len(f.events())
	got, err := f.svc.SetClassification(ctx, me, shared.ID, ClassConfidential, "")
	if err != nil || got.IsPublic || got.Indexable {
		t.Fatalf("raised %+v %v", got, err)
	}
	if n := f.count(`SELECT count(*) FROM kb.share_links WHERE document_id = $1 AND revoked_at IS NULL`, shared.ID); n != 0 {
		t.Fatalf("%d live links after raising", n)
	}
	evs := f.events()
	if len(evs) != before+1 || evs[len(evs)-1].Kind != EventUnpublish || evs[len(evs)-1].Doc != shared.ID {
		t.Fatalf("events %+v", evs[before:])
	}

	linked := f.doc(f.owner, "Có link", "Bài.")
	if _, _, err := f.svc.CreateShareLink(ctx, me, linked.ID, ShareNever); err != nil {
		t.Fatal(err)
	}
	res, err := f.svc.CaptureClassify(ctx, me, linked.ID, AdvisorClass{Classification: ClassConfidential,
		Meta: &ClassificationMeta{Verdict: VerdictUnsure, Probabilities: ClassProbabilities{Normal: 0.45, Confidential: 0.5}}}, "op-adv-1")
	if err != nil || !res.Applied || res.Document.Classification != ClassConfidential || res.Document.ClassificationBy != ClassifiedByAdvisor {
		t.Fatalf("advisor raised %+v %v", res, err)
	}
	if n := f.count(`SELECT count(*) FROM kb.share_links WHERE document_id = $1 AND revoked_at IS NULL`, linked.ID); n != 0 {
		t.Fatalf("%d live links after the Advisor raised it", n)
	}
	if n := f.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND classification_meta->>'verdict' = 'unsure'
		AND classification_meta ? 'at'`, linked.ID); n != 1 {
		t.Fatal("the Advisor's weighing is not kept")
	}

	private := f.doc(f.owner, "Riêng", "Bài.")
	before = len(f.events())
	if _, err := f.svc.SetClassification(ctx, me, private.ID, ClassConfidential, ""); err != nil {
		t.Fatal(err)
	}
	if len(f.events()) != before {
		t.Fatal("raising a private document was logged")
	}
}
