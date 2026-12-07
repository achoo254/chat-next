package kb

import (
	"context"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

// archItem is a valid article of source; url "" gives one of its own.
func archItem(key string, source int64, url string) ArchItemInput {
	if url == "" {
		url = "https://blog.example.test/" + key
	}
	return ArchItemInput{Key: key, Kind: ArchItemPattern, Title: "Code mode", Summary: "Một mẫu gọi công cụ bằng mã.\nDòng hai.",
		PrimaryURL: url, SourceID: source, SocialScore: 120, Score: 80, SeenAt: testClock.Add(-time.Hour)}
}

// archTrialSources lists n telegram sources of the owner on trial.
func (f *fixture) archTrialSources(pc int64, refs ...string) []int64 {
	f.t.Helper()
	f.archCandidates(pc, refs...)
	ids := make([]int64, len(refs))
	for i, r := range refs {
		ids[i] = f.archSource(f.owner, r).ID
		f.archDecide(pc, ids[i], ArchApprove)
	}
	return ids
}

// The same article from two sources is one item that counts both; the same
// source again counts nothing more.
func TestArchItemsMergeOnKey(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	me := Viewer{f.owner}
	src := f.archTrialSources(pc, "first_src", "second_src")
	res, err := f.svc.AddArchItems(ctx, me, pc, []ArchItemInput{archItem("code-mode-01", src[0], "https://Blog.Example.test/code-mode")}, "")
	if err != nil || res.Added != 1 || res.Merged != 0 {
		t.Fatalf("add %+v %v", res, err)
	}
	again := archItem("code-mode-01", src[1], "https://blog.example.test/code-mode")
	again.Score, again.SocialScore, again.Title = 95, 10, "Another title"
	again.SeenAt = testClock
	if res, err = f.svc.AddArchItems(ctx, me, pc, []ArchItemInput{again}, ""); err != nil || res.Merged != 1 {
		t.Fatalf("merge %+v %v", res, err)
	}
	if _, err = f.svc.AddArchItems(ctx, me, pc, []ArchItemInput{again}, ""); err != nil {
		t.Fatal(err)
	}
	items, err := f.svc.ListArchItems(ctx, me, ArchItemFilter{})
	if err != nil || len(items) != 1 {
		t.Fatalf("list %+v %v", items, err)
	}
	it := items[0]
	if it.SourceCount != 2 || len(it.SourceIDs) != 2 || it.Score != 95 || it.SocialScore != 120 || it.Title != "Code mode" ||
		it.Summary != "Một mẫu gọi công cụ bằng mã.\nDòng hai." || it.PrimaryHost != "blog.example.test" || it.Unreadable ||
		!it.LastSeenAt.Equal(testClock) || !it.FirstSeenAt.Equal(testClock.Add(-time.Hour)) {
		t.Fatalf("merged %+v", it)
	}
	// The texts are sealed at rest.
	if n := f.count(`SELECT count(*) FROM kb.arch_items WHERE position('Code mode'::bytea IN title_sealed) > 0`); n != 0 {
		t.Fatal("title stored in clear")
	}
	// Another service without the key shows the item as unreadable.
	other := f.service()
	if items, err := other.ListArchItems(ctx, me, ArchItemFilter{}); err != nil || !items[0].Unreadable || items[0].Title != "" {
		t.Fatalf("without key %+v %v", items, err)
	}
	if _, err := other.AddArchItems(ctx, me, pc, []ArchItemInput{again}, ""); err == nil {
		t.Fatal("kept without a text key")
	}
}

// The source that brought an item, read anew, rewrites its title and summary;
// nothing else changes.
func TestArchItemsFirstSourceRewritesTexts(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	me := Viewer{f.owner}
	src := f.archTrialSources(pc, "first_src")
	first := archItem("retitle-01", src[0], "")
	first.Title = "Good morning people"
	if _, err := f.svc.AddArchItems(ctx, me, pc, []ArchItemInput{first}, ""); err != nil {
		t.Fatal(err)
	}
	again := first
	again.Title, again.Summary = "Why we chose a queue", "Bài viết lại."
	if _, err := f.svc.AddArchItems(ctx, me, pc, []ArchItemInput{again}, ""); err != nil {
		t.Fatal(err)
	}
	items, err := f.svc.ListArchItems(ctx, me, ArchItemFilter{})
	if err != nil || len(items) != 1 || items[0].Title != "Why we chose a queue" || items[0].Summary != "Bài viết lại." || items[0].SourceCount != 1 {
		t.Fatalf("rewritten %+v %v", items, err)
	}
}

func TestArchItemsPerOwnerAndRead(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	me := Viewer{f.owner}
	src := f.archTrialSources(pc, "read_src")
	var batch []ArchItemInput
	for _, k := range []string{"item-key-01", "item-key-02", "item-key-03"} {
		batch = append(batch, archItem(k, src[0], ""))
	}
	batch[2].Kind = ArchItemRelease
	if _, err := f.svc.AddArchItems(ctx, me, pc, batch, "items-1"); err != nil {
		t.Fatal(err)
	}
	// A source of someone else is refused, and invalid items refuse the batch.
	theirs := f.machine(f.other, "theirs", 9)
	if _, err := f.svc.SetArchReader(ctx, Viewer{f.other}, theirs, ""); err != nil {
		t.Fatal(err)
	}
	_, err := f.svc.AddArchItems(ctx, Viewer{f.other}, theirs, []ArchItemInput{archItem("their-key-1", src[0], "")}, "")
	isErr(t, err, ErrInvalid, "a source of someone else")
	bad := archItem("bad-url-key", src[0], "javascript:alert(1)")
	_, err = f.svc.AddArchItems(ctx, me, pc, []ArchItemInput{archItem("fine-key-01", src[0], ""), bad}, "")
	isErr(t, err, ErrInvalid, "bad url")
	bad = archItem("short", src[0], "")
	_, err = f.svc.AddArchItems(ctx, me, pc, []ArchItemInput{bad}, "")
	isErr(t, err, ErrInvalid, "short key")

	if items, _ := f.svc.ListArchItems(ctx, Viewer{f.other}, ArchItemFilter{}); len(items) != 0 {
		t.Fatalf("another owner lists %+v", items)
	}
	if n, _ := f.svc.MarkArchItemsRead(ctx, Viewer{f.other}, nil, true, ""); n != 0 {
		t.Fatalf("another owner marked %d", n)
	}
	items, err := f.svc.ListArchItems(ctx, me, ArchItemFilter{})
	if err != nil || len(items) != 3 || items[0].ID < items[1].ID {
		t.Fatalf("list %+v %v", items, err)
	}
	if rel, _ := f.svc.ListArchItems(ctx, me, ArchItemFilter{Kind: ArchItemRelease}); len(rel) != 1 {
		t.Fatalf("releases %+v", rel)
	}
	if page, _ := f.svc.ListArchItems(ctx, me, ArchItemFilter{BeforeID: items[0].ID, Limit: 1}); len(page) != 1 || page[0].ID != items[1].ID {
		t.Fatalf("page %+v", page)
	}
	if unread, err := f.svc.ListArchItems(ctx, me, ArchItemFilter{UnreadOnly: true}); err != nil || len(unread) != 3 {
		t.Fatalf("unread %d %v", len(unread), err)
	}
	if n, err := f.svc.MarkArchItemsRead(ctx, me, []int64{items[0].ID}, false, ""); err != nil || n != 1 {
		t.Fatalf("mark %d %v", n, err)
	}
	if unread, _ := f.svc.ListArchItems(ctx, me, ArchItemFilter{UnreadOnly: true}); len(unread) != 2 {
		t.Fatalf("unread list %+v", unread)
	}
	if n, err := f.svc.MarkArchItemsRead(ctx, me, nil, true, ""); err != nil || n != 2 {
		t.Fatalf("mark all %d %v", n, err)
	}
	if unread, _ := f.svc.ListArchItems(ctx, me, ArchItemFilter{UnreadOnly: true}); len(unread) != 0 {
		t.Fatalf("unread after %d", len(unread))
	}
	_, err = f.svc.MarkArchItemsRead(ctx, me, nil, false, "")
	isErr(t, err, ErrInvalid, "nothing named")
	_, err = f.svc.ListArchItems(ctx, me, ArchItemFilter{Limit: ArchItemsPageMax + 1})
	isErr(t, err, ErrInvalid, "page too large")
}

// A post without a link to an article is kept for its own words; a long
// title is cut; an empty title is refused.
func TestArchItemsWithoutLinkAndLongTitle(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	me := Viewer{f.owner}
	src := f.archTrialSources(pc, "own_posts")
	own := archItem("own-post-0001", src[0], "")
	own.PrimaryURL = "  "
	own.Title = strings.Repeat("Tiêu đề rất dài ", 20)
	if res, err := f.svc.AddArchItems(ctx, me, pc, []ArchItemInput{own}, ""); err != nil || res.Added != 1 {
		t.Fatalf("own post %+v %v", res, err)
	}
	items, err := f.svc.ListArchItems(ctx, me, ArchItemFilter{})
	if err != nil || len(items) != 1 || items[0].PrimaryURL != "" || items[0].PrimaryHost != "" ||
		utf8.RuneCountInString(items[0].Title) > archItemTitleMax || !strings.HasPrefix(items[0].Title, "Tiêu đề rất dài") {
		t.Fatalf("own post %+v %v", items, err)
	}
	empty := archItem("empty-title-1", src[0], "")
	empty.Title = " "
	_, err = f.svc.AddArchItems(ctx, me, pc, []ArchItemInput{empty}, "")
	isErr(t, err, ErrInvalid, "empty title")
}

// A merge seals the kept texts again under the current key, and replaces
// texts that no longer open under any key by those sent.
func TestArchItemsMergeRefreshesSealedTexts(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	me := Viewer{f.owner}
	src := f.archTrialSources(pc, "seal_one", "seal_two", "seal_three")
	if _, err := f.svc.AddArchItems(ctx, me, pc, []ArchItemInput{archItem("sealed-item-1", src[0], "")}, ""); err != nil {
		t.Fatal(err)
	}
	sealed := func() []byte {
		var b []byte
		if err := f.st.Pool().QueryRow(ctx, `SELECT title_sealed FROM kb.arch_items WHERE item_key = 'sealed-item-1'`).Scan(&b); err != nil {
			t.Fatal(err)
		}
		return b
	}
	before := sealed()

	// The key rotated: the merge seals the first title again under the new key.
	newKey := []byte("another session key of 32 bytes!")
	rotated := f.service()
	if err := rotated.EnableArch(ArchConfig{SessionKey: newKey, SessionKeyPrevious: intelKey}); err != nil {
		t.Fatal(err)
	}
	again := archItem("sealed-item-1", src[1], "")
	again.Title = "Second title"
	if res, err := rotated.AddArchItems(ctx, me, pc, []ArchItemInput{again}, ""); err != nil || res.Merged != 1 {
		t.Fatalf("merge %+v %v", res, err)
	}
	if string(sealed()) == string(before) {
		t.Fatal("not sealed again under the new key")
	}
	onlyNew := f.service()
	if err := onlyNew.EnableArch(ArchConfig{SessionKey: newKey}); err != nil {
		t.Fatal(err)
	}
	if items, err := onlyNew.ListArchItems(ctx, me, ArchItemFilter{}); err != nil || items[0].Unreadable || items[0].Title != "Code mode" {
		t.Fatalf("after rotation %+v %v", items, err)
	}

	// Texts no key opens are replaced by those sent with the next merge.
	lost := f.service()
	if err := lost.EnableArch(ArchConfig{SessionKey: []byte("a third session key of 32 bytes!")}); err != nil {
		t.Fatal(err)
	}
	third := archItem("sealed-item-1", src[2], "")
	third.Title = "Third title"
	if _, err := lost.AddArchItems(ctx, me, pc, []ArchItemInput{third}, ""); err != nil {
		t.Fatal(err)
	}
	if items, err := lost.ListArchItems(ctx, me, ArchItemFilter{}); err != nil || items[0].Unreadable || items[0].Title != "Third title" ||
		items[0].SourceCount != 3 {
		t.Fatalf("after a lost key %+v %v", items, err)
	}
}
