package kb

import (
	"context"
	"slices"
	"testing"
)

// Suggestions are the owner's tags from other documents whose words are all
// in this one, most used first; never a tag it has, another user's tag, nor
// for anyone but the owner.
func TestSuggestTags(t *testing.T) {
	f := open(t)
	ctx := context.Background()
	tag := func(d Document, tags ...string) {
		t.Helper()
		if _, err := f.svc.SetTags(ctx, Viewer{f.owner}, d.ID, tags, ""); err != nil {
			t.Fatal(err)
		}
	}
	a := f.doc(f.owner, "Mạng", "Cấu hình tường lửa")
	b := f.doc(f.owner, "Máy chủ", "Nginx và tường lửa")
	tag(a, "Tường lửa", "Mạng riêng")
	tag(b, "tường lửa", "Nginx")
	other := f.doc(f.other, "Của người khác", "x")
	if _, err := f.svc.SetTags(ctx, Viewer{f.other}, other.ID, []string{"Cấu hình"}, ""); err != nil {
		t.Fatal(err)
	}

	target := f.doc(f.owner, "Ghi chú", "Cấu hình tuong lua cho nginx; mạng nội bộ")
	got, err := f.svc.SuggestTags(ctx, Viewer{f.owner}, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	// "Tường lửa" twice (any case), then Nginx; "Mạng riêng" lacks "riêng";
	// "Cấu hình" is another user's tag.
	if len(got) != 2 || !slices.ContainsFunc(got, func(s string) bool { return s == "Tường lửa" || s == "tường lửa" }) || got[1] != "Nginx" {
		t.Fatalf("suggested %v", got)
	}

	tag(target, "Nginx")
	if got, _ = f.svc.SuggestTags(ctx, Viewer{f.owner}, target.ID); slices.Contains(got, "Nginx") {
		t.Fatalf("a tag the document has was suggested: %v", got)
	}
	if _, err := f.svc.SuggestTags(ctx, Viewer{f.other}, target.ID); err == nil {
		t.Fatal("another user got suggestions for the owner's document")
	}
	if _, err := f.svc.SuggestTags(ctx, Guest, target.ID); err == nil {
		t.Fatal("a guest got suggestions")
	}
}
