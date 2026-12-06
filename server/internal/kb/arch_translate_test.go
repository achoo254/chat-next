package kb

import (
	"context"
	"errors"
	"testing"
)

// The reader lists the items still in their article's own words, newest
// first, hands back their Vietnamese, and the article's own title is kept
// beside it, sealed; a second translation changes nothing, the first source
// sending its text again brings the item back, and only the chosen reader may.
func TestArchItemsTranslate(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	me := Viewer{f.owner}
	mac := f.machine(f.owner, "mac", 2)
	src := f.archTrialSources(pc, "first_src", "second_src")
	older := archItem("translate-01", src[0], "")
	older.Title = "Why we chose a queue"
	newer := archItem("translate-02", src[0], "")
	newer.Title = "Rate limits for many tenants"
	if _, err := f.svc.AddArchItems(ctx, me, pc, []ArchItemInput{older, newer}, ""); err != nil {
		t.Fatal(err)
	}

	todo, err := f.svc.ArchItemsToTranslate(ctx, me, pc, 10)
	if err != nil || len(todo) != 2 || todo[0].Key != "translate-02" || todo[0].Title != "Rate limits for many tenants" || todo[0].PrimaryHost != "blog.example.test" {
		t.Fatalf("to translate %+v %v", todo, err)
	}
	if _, err := f.svc.ArchItemsToTranslate(ctx, me, mac, 10); !errors.Is(err, ErrArchNotReader) {
		t.Fatalf("another machine listed: %v", err)
	}
	if _, err := f.svc.TranslateArchItems(ctx, me, mac, []ArchTranslation{{Key: "translate-02", Title: "x", Summary: "y"}}, ""); !errors.Is(err, ErrArchNotReader) {
		t.Fatalf("another machine translated: %v", err)
	}
	if _, err := f.svc.TranslateArchItems(ctx, me, pc, []ArchTranslation{{Key: "translate-02", Title: "", Summary: "y"}}, ""); err == nil {
		t.Fatal("an empty title was kept")
	}

	vi := ArchTranslation{Key: "translate-02", Title: "Giới hạn tốc độ cho nhiều tenant", Summary: "Cách chia hạn mức theo tenant."}
	res, err := f.svc.TranslateArchItems(ctx, me, pc, []ArchTranslation{vi, {Key: "translate-99", Title: "Không có", Summary: "Không có."}}, "")
	if err != nil || res.Translated != 1 || res.Skipped != 1 {
		t.Fatalf("translate %+v %v", res, err)
	}
	// Translated once: a second translation of the same item changes nothing.
	again := vi
	again.Title = "Bản khác"
	if res, err := f.svc.TranslateArchItems(ctx, me, pc, []ArchTranslation{again}, ""); err != nil || res.Translated != 0 || res.Skipped != 1 {
		t.Fatalf("again %+v %v", res, err)
	}
	items, err := f.svc.ListArchItems(ctx, me, ArchItemFilter{})
	if err != nil || len(items) != 2 {
		t.Fatalf("list %+v %v", items, err)
	}
	got := items[0]
	if got.Title != vi.Title || got.Summary != vi.Summary || got.OriginalTitle != "Rate limits for many tenants" || got.Unreadable {
		t.Fatalf("translated %+v", got)
	}
	// The article page's own title, when the machine sends one, replaces a post's first line.
	page := ArchTranslation{Key: "translate-01", Title: "Vì sao chọn hàng đợi", Summary: "Bài về hàng đợi.", OriginalTitle: "  Why we chose a queue (engineering blog)  "}
	if res, err := f.svc.TranslateArchItems(ctx, me, pc, []ArchTranslation{page}, ""); err != nil || res.Translated != 1 {
		t.Fatalf("with page title %+v %v", res, err)
	}
	if items, _ := f.svc.ListArchItems(ctx, me, ArchItemFilter{}); items[1].OriginalTitle != "Why we chose a queue (engineering blog)" || items[1].Title != "Vì sao chọn hàng đợi" {
		t.Fatalf("page title %+v", items[1])
	}
	if n := f.count(`SELECT count(*) FROM kb.arch_items WHERE position('Rate limits'::bytea IN original_title_sealed) > 0`); n != 0 {
		t.Fatal("original title stored in clear")
	}
	if todo, err := f.svc.ArchItemsToTranslate(ctx, me, pc, 10); err != nil || len(todo) != 0 {
		t.Fatalf("left %+v %v", todo, err)
	}

	// Another source's copy keeps the Vietnamese; the first source sending its text again brings the item back.
	copied := newer
	copied.SourceID = src[1]
	if _, err := f.svc.AddArchItems(ctx, me, pc, []ArchItemInput{copied}, ""); err != nil {
		t.Fatal(err)
	}
	if items, _ := f.svc.ListArchItems(ctx, me, ArchItemFilter{}); items[0].Title != vi.Title || items[0].OriginalTitle == "" {
		t.Fatalf("copy rewrote %+v", items[0])
	}
	if _, err := f.svc.AddArchItems(ctx, me, pc, []ArchItemInput{newer}, ""); err != nil {
		t.Fatal(err)
	}
	if todo, err := f.svc.ArchItemsToTranslate(ctx, me, pc, 10); err != nil || len(todo) != 1 || todo[0].Key != "translate-02" || todo[0].PrimaryURL == "" {
		t.Fatalf("after rewrite %+v %v", todo, err)
	}
}
