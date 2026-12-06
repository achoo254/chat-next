package kb

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func archNotesInput(week string, notes ...ArchPatternNote) ArchNotesInput {
	return ArchNotesInput{Week: week, Digest: ArchNoteText{Title: "Tóm tắt kiến trúc tuần " + week,
		Markdown: "> Viết tự động từ nguồn ngoài, chưa kiểm chứng.\n\n## Điểm chính\n\nTuần này nhiều bài về **rate limit** cho API nhiều tenant."}, Notes: notes}
}

func archPattern(key, title, body string) ArchPatternNote {
	return ArchPatternNote{Key: key, ArchNoteText: ArchNoteText{Title: title, Markdown: body}}
}

// The reader lists the week's kept news, best first; only the reader may.
func TestArchItemsRecent(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	me := Viewer{f.owner}
	mac := f.machine(f.owner, "mac", 2)
	src := f.archTrialSources(pc, "recent_src")
	low := archItem("recent-low-01", src[0], "")
	low.Score = 40
	high := archItem("recent-high-01", src[0], "")
	high.Score = 90
	if _, err := f.svc.AddArchItems(ctx, me, pc, []ArchItemInput{low, high}, ""); err != nil {
		t.Fatal(err)
	}
	since := testClock.Add(-7 * 24 * time.Hour)
	got, err := f.svc.ArchItemsRecent(ctx, me, pc, since, 80)
	if err != nil || len(got) != 2 || got[0].Score != 90 || got[0].PrimaryHost != "blog.example.test" || got[1].Title != "Code mode" {
		t.Fatalf("recent %+v %v", got, err)
	}
	if got, err := f.svc.ArchItemsRecent(ctx, me, pc, testClock.Add(time.Hour), 80); err != nil || len(got) != 0 {
		t.Fatalf("after since %+v %v", got, err)
	}
	if _, err := f.svc.ArchItemsRecent(ctx, me, mac, since, 80); !errors.Is(err, ErrArchNotReader) {
		t.Fatalf("another machine listed: %v", err)
	}
	if _, err := f.svc.ArchItemsRecent(ctx, me, pc, since, 81); !errors.Is(err, ErrInvalid) {
		t.Fatalf("limit over the bound: %v", err)
	}
}

// The week's digest and notes become private AI-made notes in «Kiến trúc»,
// found by search; the same week or topic again is a new version of the
// same document, and a note the owner trashed or hid is left alone.
func TestSaveArchNotes(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	me := Viewer{f.owner}
	mac := f.machine(f.owner, "mac", 2)
	tenantRate := archPattern("rate-limit-per-tenant", "Giới hạn tốc độ theo tenant",
		"> Viết tự động từ nguồn ngoài, chưa kiểm chứng.\n\n## Vấn đề\n\nAPI nhiều tenant cần rate limit riêng.\n\n## Giải pháp\n\nToken bucket theo tenant.")
	queue := archPattern("outbox-pattern", "Outbox", "## Vấn đề\n\nGhi DB và gửi sự kiện cùng lúc.")

	if _, err := f.svc.SaveArchNotes(ctx, me, mac, archNotesInput("2026-W49", tenantRate), ""); !errors.Is(err, ErrArchNotReader) {
		t.Fatalf("another machine saved: %v", err)
	}
	for _, bad := range []ArchNotesInput{
		archNotesInput("2026-49", tenantRate),
		archNotesInput("2026-W49", archPattern("Rate Limit", "x", "y")),
		archNotesInput("2026-W49", tenantRate, tenantRate),
		archNotesInput("2026-W49", archPattern("a", "", "y")),
		archNotesInput("2026-W49", archPattern("a", "x", "y"), archPattern("b", "x", "y"), archPattern("c", "x", "y"),
			archPattern("d", "x", "y"), archPattern("e", "x", "y"), archPattern("f", "x", "y")),
	} {
		if _, err := f.svc.SaveArchNotes(ctx, me, pc, bad, ""); !errors.Is(err, ErrInvalid) {
			t.Fatalf("bad input kept %+v: %v", bad, err)
		}
	}

	res, err := f.svc.SaveArchNotes(ctx, me, pc, archNotesInput("2026-W49", tenantRate, queue), "op-notes-1")
	if err != nil || res.Digest.Action != archNoteCreated || len(res.Notes) != 2 || res.Notes[0].Action != archNoteCreated || res.CollectionID == "" {
		t.Fatalf("save %+v %v", res, err)
	}
	// The same call after a lost answer writes nothing twice.
	if again, err := f.svc.SaveArchNotes(ctx, me, pc, archNotesInput("2026-W49", tenantRate, queue), "op-notes-1"); err != nil || again.Digest.DocumentID != res.Digest.DocumentID {
		t.Fatalf("retry %+v %v", again, err)
	}
	if n := f.count(`SELECT count(*) FROM kb.documents WHERE owner_id = $1`, f.owner); n != 3 {
		t.Fatalf("documents %d", n)
	}
	if n := f.count(`SELECT count(*) FROM kb.collections WHERE owner_id = $1 AND name = 'Kiến trúc'`, f.owner); n != 1 {
		t.Fatalf("collections %d", n)
	}
	doc, err := f.svc.GetDocument(ctx, me, res.Notes[0].DocumentID)
	if err != nil || doc.CollectionID != res.CollectionID || doc.Scope != ScopePersonal || doc.IsPublic || len(doc.Tags) != 1 || doc.Tags[0] != ArchPatternTag {
		t.Fatalf("note %+v %v", doc, err)
	}
	if n := f.count(`SELECT count(*) FROM kb.versions WHERE document_id = $1 AND ai_made`, res.Notes[0].DocumentID); n != 1 {
		t.Fatalf("not AI-made: %d", n)
	}
	if dg, _ := f.svc.GetDocument(ctx, me, res.Digest.DocumentID); len(dg.Tags) != 1 || dg.Tags[0] != ArchDigestTag {
		t.Fatalf("digest tags %v", dg.Tags)
	}
	// An AI session finds the note with the normal search.
	page, err := f.svc.SearchForAI(ctx, me, AIPathMCP, SearchRequest{Query: "rate limit API nhiều tenant", Limit: 10})
	if err != nil || !hitsDocument(page, res.Notes[0].DocumentID) {
		t.Fatalf("search %+v %v", page, err)
	}

	// The same week and topic again: new versions of the same documents; the same text changes nothing.
	tenantRate.Markdown += "\n\n## Đánh đổi\n\nTốn bộ nhớ."
	res2, err := f.svc.SaveArchNotes(ctx, me, pc, archNotesInput("2026-W49", tenantRate, queue), "")
	if err != nil || res2.Digest.Action != archNoteUnchanged || res2.Notes[0].Action != archNoteUpdated || res2.Notes[0].DocumentID != res.Notes[0].DocumentID ||
		res2.Notes[1].Action != archNoteUnchanged {
		t.Fatalf("again %+v %v", res2, err)
	}
	if vs, err := f.svc.ListVersions(ctx, me, res.Notes[0].DocumentID); err != nil || len(vs) != 2 {
		t.Fatalf("versions %+v %v", vs, err)
	}

	// The owner trashes one note and hides the other from AI: both are left alone.
	if _, err := f.svc.TrashDocument(ctx, me, res.Notes[1].DocumentID, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.SetDocumentHiddenFromAI(ctx, me, res.Notes[0].DocumentID, true, ""); err != nil {
		t.Fatal(err)
	}
	tenantRate.Markdown += "\n\nThêm."
	queue.Markdown += "\n\nThêm."
	// A key of the AWS form, built here so no key-shaped text sits in the source.
	secret := archPattern("leaked-key", "Khoá lộ", "Khoá "+"AKIA"+strings.Repeat("Q", 16)+" trong bài.")
	res3, err := f.svc.SaveArchNotes(ctx, me, pc, archNotesInput("2026-W50", tenantRate, queue, secret), "")
	if err != nil || res3.Digest.Action != archNoteCreated || res3.Notes[0].Reason != "hidden_from_ai" || res3.Notes[1].Reason != "trashed" ||
		res3.Notes[2].Action != archNoteSkipped || res3.Notes[2].Reason != "secret" {
		t.Fatalf("skips %+v %v", res3, err)
	}
	if vs, _ := f.svc.ListVersions(ctx, me, res.Notes[0].DocumentID); len(vs) != 2 {
		t.Fatalf("hidden note rewritten: %d versions", len(vs))
	}

	// The web: the latest week's digest with a plain excerpt, and the notes not in the trash.
	view, err := f.svc.ArchNotes(ctx, me)
	if err != nil || view.Digest == nil || view.Digest.Week != "2026-W50" || view.Digest.DocumentID != res3.Digest.DocumentID ||
		strings.Contains(view.Digest.Excerpt, "Viết tự động") || strings.ContainsAny(view.Digest.Excerpt, "#*>") ||
		!strings.Contains(view.Digest.Excerpt, "Điểm chính Tuần này nhiều bài về rate limit") || len(view.Notes) != 1 ||
		view.Notes[0].DocumentID != res.Notes[0].DocumentID {
		t.Fatalf("view %+v %v", view, err)
	}
	if other, err := f.svc.ArchNotes(ctx, Viewer{f.other}); err != nil || other.Digest != nil || len(other.Notes) != 0 {
		t.Fatalf("another account sees %+v %v", other, err)
	}

	// A collection gone (its documents left at the top level) is made again for new documents.
	if _, err := f.st.Pool().Exec(ctx, `DELETE FROM kb.collections WHERE id = $1`, res.CollectionID); err != nil {
		t.Fatal(err)
	}
	res4, err := f.svc.SaveArchNotes(ctx, me, pc, archNotesInput("2026-W51"), "")
	if err != nil || res4.CollectionID == res.CollectionID || res4.Digest.Action != archNoteCreated {
		t.Fatalf("after deleting the collection %+v %v", res4, err)
	}

	// Deleting the account takes the rows with it.
	f.deleteAccount(f.owner)
	if _, err := f.svc.DeleteAccount(ctx, f.owner); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT count(*) FROM kb.arch_notes WHERE owner_id = $1`, f.owner); n != 0 {
		t.Fatalf("notes left %d", n)
	}
}

func hitsDocument(page SearchPage, id string) bool {
	for _, h := range page.Hits {
		if h.Document.ID == id {
			return true
		}
	}
	return false
}

func TestArchExcerpt(t *testing.T) {
	got := archExcerpt("> Viết tự động.\n\n# Tiêu đề\n\n- **Một** `điểm`\n```\nrm -rf /\n```\n" + strings.Repeat("chữ ", 200))
	if !strings.HasPrefix(got, "Tiêu đề Một điểm rm -rf / chữ") || len([]rune(got)) > archExcerptMax {
		t.Fatalf("excerpt %q", got)
	}
}
