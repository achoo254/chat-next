package kb

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func capture(title string) Capture {
	return Capture{
		Title: title, Markdown: "> [!TLDR]\n> Tăng kích cỡ pool.\n\n## Khi nào dùng\n\nKhi pool đầy.", Lang: "vi",
		Origin: OriginAISession, OriginRef: "session:0f1e2d3c", AIModel: "claude-sonnet-5-5", Confidence: 0.8,
	}
}

// A capture lands private in the owner's «AI ghi» collection, AI-made, with
// where it came from; every capture of the owner shares that one collection,
// which cannot be deleted. A person's document reads human.
func TestCapture(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	d, err := f.svc.Capture(ctx, me, capture("Pool Postgres bị đầy"), "op-cap-1")
	if err != nil {
		t.Fatal(err)
	}
	if d.Origin != OriginAISession || d.OriginRef != "session:0f1e2d3c" || d.AIModel != "claude-sonnet-5-5" || d.Confidence == nil ||
		*d.Confidence < 0.79 || *d.Confidence > 0.81 || d.ReviewedAt != nil || d.IsPublic || d.Scope != ScopePersonal || d.CollectionID == "" {
		t.Fatalf("captured %+v", d)
	}
	var purpose, name string
	var aiMade bool
	if err := f.st.Pool().QueryRow(ctx, `SELECT c.purpose, c.name, v.ai_made FROM kb.collections c, kb.versions v
		WHERE c.id = $1 AND v.document_id = $2 AND v.version = 1`, d.CollectionID, d.ID).Scan(&purpose, &name, &aiMade); err != nil {
		t.Fatal(err)
	}
	if purpose != AIInboxPurpose || name != "AI ghi" || !aiMade {
		t.Fatalf("collection %q %q, ai_made %v", purpose, name, aiMade)
	}
	// The same op after a lost answer is the same document.
	if again, err := f.svc.Capture(ctx, me, capture("Pool Postgres bị đầy"), "op-cap-1"); err != nil || again.ID != d.ID {
		t.Fatalf("retry %v %v", again.ID, err)
	}
	second, err := f.svc.Capture(ctx, me, capture("Khoá đọc khi migrate"), "op-cap-2")
	if err != nil || second.CollectionID != d.CollectionID {
		t.Fatalf("second capture %+v %v", second, err)
	}
	if err := f.svc.DeleteCollection(ctx, me, d.CollectionID, ""); !errors.Is(err, ErrForbidden) {
		t.Fatalf("delete «AI ghi»: %v", err)
	}
	if person := f.doc(f.owner, "Ghi chú tay", "x"); person.Origin != OriginHuman {
		t.Fatalf("a person's document reads %q", person.Origin)
	}
}

// A capture names a source other than a person, ids only, a confidence of 0
// to 1, and never holds a secret.
func TestCaptureRefuses(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	bad := []func(*Capture){
		func(c *Capture) { c.Origin = OriginHuman },
		func(c *Capture) { c.Origin = "rumour" },
		func(c *Capture) { c.OriginRef = "what the customer said" },
		func(c *Capture) { c.AIModel = "model with spaces" },
		func(c *Capture) { c.Confidence = 1.5 },
		func(c *Capture) { c.Lang = "fr" },
		func(c *Capture) { c.Title = "  " },
	}
	for i, change := range bad {
		in := capture("Bài")
		change(&in)
		if _, err := f.svc.Capture(ctx, me, in, ""); !errors.Is(err, ErrInvalid) {
			t.Fatalf("case %d: %v, want ErrInvalid", i, err)
		}
	}
	secret := capture("Khoá GitHub")
	secret.Markdown = "token ghp_" + strings.Repeat("a", 36)
	if _, err := f.svc.Capture(ctx, me, secret, ""); !errors.Is(err, ErrSecret) {
		t.Fatalf("secret: %v, want ErrSecret", err)
	}
	if n := f.count(`SELECT count(*) FROM kb.documents WHERE owner_id = $1 AND origin <> 'human'`, f.owner); n != 0 {
		t.Fatalf("%d documents captured by refused calls", n)
	}
}

// At most MaxCapturesPerDay in 24 hours, for each owner; and none while the
// owner hides «AI ghi» from AI.
func TestCaptureCapAndOff(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	first, err := f.svc.Capture(ctx, me, capture("Bài 1"), "")
	if err != nil {
		t.Fatal(err)
	}
	f.exec(`UPDATE kb.collections SET hidden_from_ai = true WHERE id = $1`, first.CollectionID)
	if _, err := f.svc.Capture(ctx, me, capture("Bài 2"), ""); !errors.Is(err, ErrCaptureOff) {
		t.Fatalf("hidden inbox: %v, want ErrCaptureOff", err)
	}
	f.exec(`UPDATE kb.collections SET hidden_from_ai = false WHERE id = $1`, first.CollectionID)
	for i := 1; i < MaxCapturesPerDay; i++ {
		f.doc(f.owner, "Đã thu", "x")
	}
	f.exec(`UPDATE kb.documents SET origin = 'work_group' WHERE owner_id = $1 AND title = 'Đã thu'`, f.owner)
	if _, err := f.svc.Capture(ctx, me, capture("Bài quá trần"), ""); !errors.Is(err, ErrCaptureCap) {
		t.Fatalf("past the cap: %v, want ErrCaptureCap", err)
	}
	// Another owner has a cap of their own.
	if _, err := f.svc.Capture(ctx, Viewer{f.other}, capture("Bài của người khác"), ""); err != nil {
		t.Fatalf("other owner: %v", err)
	}
	// A day later the window has moved.
	f.exec(`UPDATE kb.documents SET created_at = created_at - interval '25 hours' WHERE owner_id = $1`, f.owner)
	if _, err := f.svc.Capture(ctx, me, capture("Bài hôm sau"), ""); err != nil {
		t.Fatalf("a day later: %v", err)
	}
}

// The owner marks a document reviewed; nobody else can.
func TestMarkReviewed(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	d, err := f.svc.Capture(ctx, me, capture("Bài cần xem"), "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.MarkReviewed(ctx, Viewer{f.other}, d.ID, ""); err == nil {
		t.Fatal("another user marked it reviewed")
	}
	got, err := f.svc.MarkReviewed(ctx, me, d.ID, "")
	if err != nil || got.ReviewedAt == nil {
		t.Fatalf("reviewed %+v %v", got.ReviewedAt, err)
	}
	// A new AI-made version is text the owner has not seen: unreviewed again.
	edited, err := f.svc.EditForAI(ctx, me, d.ID, Edit{BaseVersion: got.Version, Title: got.Title, Markdown: "> [!TLDR]\n> Đổi pool."}, "")
	if err != nil || edited.ReviewedAt != nil {
		t.Fatalf("after an AI edit: reviewed %v, %v", edited.ReviewedAt, err)
	}
	if _, err := f.svc.MarkReviewed(ctx, me, "not-an-id", ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("bad id: %v, want ErrNotFound", err)
	}
}
