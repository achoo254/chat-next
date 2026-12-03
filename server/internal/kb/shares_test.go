package kb

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// The four cases of sharing: public or not, with a link or not. A secret
// link opens only its document by token, never /d/<uuid>; taking a document
// back stops every link; wrong, expired and revoked tokens look the same.
func TestShareRules(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	d := f.doc(f.owner, "Bí mật", "chỉ người có link")

	if _, err := f.svc.PublicDocument(ctx, d.ID); err == nil {
		t.Fatal("a private document opened at /d/")
	}
	token, st, err := f.svc.CreateShareLink(ctx, me, d.ID, Share7Days)
	if err != nil {
		t.Fatal(err)
	}
	if len(token) != 43 || !IsShareToken(token) || st.Link == nil || st.Link.Last4 != token[39:] || st.IsPublic {
		t.Fatalf("token %q, state %+v", token, st)
	}
	if f.count(`SELECT count(*) FROM kb.share_links WHERE token_hash = $1`, token) != 0 {
		t.Fatal("the token itself is stored")
	}
	got, err := f.svc.SharedByToken(ctx, token)
	if err != nil || got.ID != d.ID || !got.ByLink || got.Markdown != "chỉ người có link" {
		t.Fatalf("by link: %+v, %v", got, err)
	}
	if _, err := f.svc.PublicDocument(ctx, d.ID); err == nil {
		t.Fatal("a secret link made /d/ open")
	}

	// A new link replaces the old one.
	token2, _, err := f.svc.CreateShareLink(ctx, me, d.ID, ShareNever)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.svc.SharedByToken(ctx, token)
	isErr(t, err, ErrNotFound, "the replaced link")

	// Public and with a link; unpublishing stops both.
	if _, err := f.svc.SetPublication(ctx, me, d.ID, true, false, ""); err != nil {
		t.Fatal(err)
	}
	if pub, err := f.svc.PublicDocument(ctx, d.ID); err != nil || pub.ByLink || pub.Indexable {
		t.Fatalf("public: %+v, %v", pub, err)
	}
	if _, err := f.svc.SetPublication(ctx, me, d.ID, false, false, ""); err != nil {
		t.Fatal(err)
	}
	_, err = f.svc.SharedByToken(ctx, token2)
	isErr(t, err, ErrNotFound, "a link after unpublishing")
	_, err = f.svc.PublicDocument(ctx, d.ID)
	isErr(t, err, ErrNotFound, "/d/ after unpublishing")

	// Only the owner shares; indexable needs public.
	_, _, err = f.svc.CreateShareLink(ctx, Viewer{f.other}, d.ID, Share7Days)
	isErr(t, err, ErrNotFound, "another user's link")
	_, err = f.svc.SetPublication(ctx, me, d.ID, false, true, "")
	isErr(t, err, ErrInvalid, "indexable without public")
	_, _, err = f.svc.CreateShareLink(ctx, me, d.ID, "1y")
	isErr(t, err, ErrInvalid, "an unknown expiry")

	// Malformed tokens never reach the database.
	for _, bad := range []string{"", "short", token + "x", "../../rpc", "a b"} {
		_, err := f.svc.SharedByToken(ctx, bad)
		isErr(t, err, ErrNotFound, "token "+bad)
	}
}

// A link expires; the trash and a deleted account stop it.
func TestShareLinkEnds(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	d := f.doc(f.owner, "Hết hạn", "x")
	token, _, err := f.svc.CreateShareLink(ctx, me, d.ID, Share7Days)
	if err != nil {
		t.Fatal(err)
	}
	f.exec(`UPDATE kb.share_links SET expires_at = $2 WHERE document_id = $1`, d.ID, f.clock.Add(-time.Second))
	_, err = f.svc.SharedByToken(ctx, token)
	isErr(t, err, ErrNotFound, "an expired link")

	token, _, err = f.svc.CreateShareLink(ctx, me, d.ID, ShareNever)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.TrashDocument(ctx, me, d.ID, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.RestoreFromTrash(ctx, me, d.ID, ""); err != nil {
		t.Fatal(err)
	}
	_, err = f.svc.SharedByToken(ctx, token)
	isErr(t, err, ErrNotFound, "a link after the trash")

	g := f.doc(f.gone, "Của người sắp xoá", "x")
	gToken, _, err := f.svc.CreateShareLink(ctx, Viewer{f.gone}, g.ID, ShareNever)
	if err != nil {
		t.Fatal(err)
	}
	f.deleteAccount(f.gone)
	_, err = f.svc.SharedByToken(ctx, gToken)
	isErr(t, err, ErrNotFound, "a link of an account being deleted")
}

// An old 32-character token opens when its hash was imported; the shared
// text is the latest written by a person, and [[ ]] links point only to
// public documents.
func TestSharedTextAndOldTokens(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	target := f.doc(f.owner, "Đích", "x")
	hidden := f.doc(f.owner, "Kín", "x")
	f.publish(target.ID)
	d := f.doc(f.owner, "Nguồn", "xem [[Đích]] và [[Kín]]")
	old := "abcdefghijklmnopqrstuvwxyz012345"
	f.exec(`INSERT INTO kb.share_links (id, document_id, token_hash, last4, created_by) VALUES ($1, $2, $3, '2345', $4)`,
		newUUID(), d.ID, tokenHash(old), f.owner)
	f.exec(`INSERT INTO kb.versions (id, document_id, version, title, markdown, author_id, via, ai_made, content_hash)
		VALUES ($1, $2, 2, 'Nguồn', 'AI viết', $3, 'api', true, $4)`, newUUID(), d.ID, f.owner, contentHash("AI viết"))
	got, err := f.svc.SharedByToken(ctx, old)
	if err != nil {
		t.Fatal(err)
	}
	if got.Version != 1 || got.Markdown != "xem [[Đích]] và [[Kín]]" {
		t.Fatalf("shared version %d %q", got.Version, got.Markdown)
	}
	if len(got.PublicLinks) != 1 || got.PublicLinks["Đích"] != target.ID {
		t.Fatalf("public links %v (hidden %s)", got.PublicLinks, hidden.ID)
	}
}

// A public document shows its latest version, even one made by AI (many
// documents of the old site were written by its AI routine and public as
// they are); a secret link of the same document still skips it. An AI-only
// document can be taken down.
func TestPublicShowsLatestVersion(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	d := f.doc(f.owner, "Bài", "người viết")
	f.publish(d.ID)
	f.exec(`INSERT INTO kb.versions (id, document_id, version, title, markdown, author_id, via, ai_made, content_hash)
		VALUES ($1, $2, 2, 'Bài', 'AI viết', $3, 'api', true, $4)`, newUUID(), d.ID, f.owner, contentHash("AI viết"))
	got, err := f.svc.PublicDocument(ctx, d.ID)
	if err != nil || got.Version != 2 || got.Markdown != "AI viết" {
		t.Fatalf("public: version %d %q %v", got.Version, got.Markdown, err)
	}
	token := "abcdefghijklmnopqrstuvwxyz012345"
	f.exec(`INSERT INTO kb.share_links (id, document_id, token_hash, last4, created_by) VALUES ($1, $2, $3, '2345', $4)`,
		newUUID(), d.ID, tokenHash(token), f.owner)
	if byLink, err := f.svc.SharedByToken(ctx, token); err != nil || byLink.Version != 1 {
		t.Fatalf("by link: version %d %v", byLink.Version, err)
	}

	aiOnly, err := f.svc.createDocument(ctx, Viewer{f.owner}, NewDocument{Title: "Chỉ AI", Markdown: "x", Kind: "note", Lang: "vi"}, "", true)
	if err != nil {
		t.Fatal(err)
	}
	f.publish(aiOnly.ID)
	if got, err := f.svc.PublicDocument(ctx, aiOnly.ID); err != nil || got.Version != 1 {
		t.Fatalf("AI-only public: %+v %v", got, err)
	}
	td, err := f.svc.TakeDown(ctx, f.operator, "/d/"+aiOnly.ID, "vi phạm")
	if err != nil || td.Title != "Chỉ AI" || !td.WasPublic {
		t.Fatalf("take down an AI-only document: %+v %v", td, err)
	}
}

// A memory topic may be shared; its state says so, for the app to warn.
func TestShareStateOfMemoryTopic(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	topic := f.topic(f.owner, "Sức khoẻ", "- dị ứng tôm")
	plain := f.doc(f.owner, "Thường", "x")
	st, err := f.svc.SetPublication(ctx, me, topic.ID, true, false, "")
	if err != nil || !st.IsPublic || !st.InMemory {
		t.Fatalf("memory topic: %+v, %v", st, err)
	}
	if st, err := f.svc.ShareStateOf(ctx, me, plain.ID); err != nil || st.InMemory {
		t.Fatalf("plain document: %+v, %v", st, err)
	}
}

// The sitemap lists only public, indexable documents.
func TestSitemap(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	listed, quiet, private := f.doc(f.owner, "A", "x"), f.doc(f.owner, "B", "x"), f.doc(f.owner, "C", "x")
	if _, err := f.svc.SetPublication(ctx, me, listed.ID, true, true, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.SetPublication(ctx, me, quiet.ID, true, false, ""); err != nil {
		t.Fatal(err)
	}
	got, err := f.svc.Sitemap(ctx, 100)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].ID != listed.ID {
		t.Fatalf("sitemap %+v (private %s)", got, private.ID)
	}
}

// Replaying the log on an older copy unpublishes and revokes again.
func TestReplayUnpublishAndRevoke(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	d := f.doc(f.owner, "Cũ", "x")
	f.publish(d.ID)
	f.exec(`UPDATE kb.documents SET indexable = true WHERE id = $1`, d.ID)
	f.exec(`INSERT INTO kb.share_links (id, document_id, token_hash, created_by, created_at) VALUES ($1, $2, $3, $4, $5)`,
		newUUID(), d.ID, tokenHash("old-link-of-the-restored-copy-000000000000"), f.owner, testClock)
	at := testClock.Add(time.Hour).Unix()
	err := pgx.BeginFunc(ctx, f.st.Pool(), func(tx pgx.Tx) error {
		rep := &ReplayReport{Applied: map[string]int{}}
		if err := applyEvent(ctx, tx, tenant, Event{Kind: EventRevokeLinks, Doc: d.ID, At: at}, true, true, rep); err != nil {
			return err
		}
		if err := applyEvent(ctx, tx, tenant, Event{Kind: EventNoIndex, Doc: d.ID, At: at}, true, true, rep); err != nil {
			return err
		}
		return applyEvent(ctx, tx, tenant, Event{Kind: EventUnpublish, Doc: d.ID, At: at}, true, true, rep)
	})
	if err != nil {
		t.Fatal(err)
	}
	if f.count(`SELECT count(*) FROM kb.share_links WHERE document_id = $1 AND revoked_at IS NULL`, d.ID) != 0 ||
		f.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND (is_public OR indexable)`, d.ID) != 0 {
		t.Fatal("the replay left the document shared")
	}
}
