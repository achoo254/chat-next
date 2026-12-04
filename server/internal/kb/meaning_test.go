package kb

import (
	"context"
	"strings"
	"testing"
)

// The reads of a search by meaning hold only the viewer's own documents in
// the scope asked; passages and hits come from the search
// index; a hit names a document, it never grants one.
func TestSearchByMeaningReads(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	old := f.doc(f.owner, "Cách pha cà phê phin", "## Chuẩn bị\n\nXay hạt vừa, nước 92 độ.\n\n## Pha\n\nỦ **30 giây** rồi rót `từ từ`.")
	lib := f.doc(f.owner, "Sách về trà", "Trà xanh pha nước 80 độ.")
	if _, err := f.svc.SetScope(ctx, me, lib.ID, ScopeLibrary, ""); err != nil {
		t.Fatal(err)
	}
	newer := f.doc(f.owner, "Ghi chú họp", strings.Repeat("Nội dung rất dài. ", 60))
	theirs := f.doc(f.other, "Bài của người khác", "Không phải của tôi.")

	got, err := f.svc.CandidatesForAI(ctx, me, AIPathSemanticSearch, SearchPersonal)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 {
		t.Fatalf("personal candidates = %+v, want the two personal notes", got)
	}
	for _, c := range got {
		if c.ID != newer.ID && c.ID != old.ID {
			t.Fatalf("candidate %s, want only the owner's personal notes", c.ID)
		}
		if n := len([]rune(c.Summary)); c.ID == newer.ID && (n > MeaningSummaryChars+1 || !strings.HasSuffix(c.Summary, "…")) {
			t.Fatalf("summary of %d characters %q, want it cut to %d", n, c.Summary, MeaningSummaryChars)
		}
	}
	inLib, err := f.svc.CandidatesForAI(ctx, me, AIPathSemanticSearch, SearchLibrary)
	if err != nil || len(inLib) != 1 || inLib[0].ID != lib.ID {
		t.Fatalf("library candidates = %+v, %v; want only the library document", inLib, err)
	}

	passages, err := f.svc.PassagesForAI(ctx, me, AIPathSemanticSearch, SearchPersonal, []string{old.ID, theirs.ID, lib.ID})
	if err != nil {
		t.Fatal(err)
	}
	if len(passages) == 0 {
		t.Fatal("no passage of the coffee note")
	}
	for _, p := range passages {
		if p.DocumentID != old.ID {
			t.Fatalf("passage of %s, want only the coffee note (the other user's and the library one are out of reach)", p.DocumentID)
		}
	}
	var brew MeaningPassage
	for _, p := range passages {
		if strings.Contains(p.Text, "rồi rót") {
			brew = p
		}
	}
	if brew.Anchor == "" {
		t.Fatalf("passages %+v lack the brewing step", passages)
	}

	hits, err := f.svc.MeaningHitsForAI(ctx, me, AIPathSemanticSearch, SearchAll, []MeaningRef{
		{DocumentID: newer.ID, Relevance: 0.6},
		{DocumentID: old.ID, Anchor: brew.Anchor, Relevance: 0.9},
		{DocumentID: theirs.ID, Relevance: 1},
		{DocumentID: "not-an-id", Relevance: 1},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(hits) != 2 || hits[0].Document.ID != old.ID || hits[1].Document.ID != newer.ID {
		t.Fatalf("hits = %+v, want the coffee note then the meeting note, never the other user's", hits)
	}
	if hits[0].Anchor != brew.Anchor || len(hits[0].Snippet) != 1 || !strings.Contains(hits[0].Snippet[0].Text, "Ủ 30 giây") {
		t.Fatalf("hit %+v, want the brewing passage as its snippet", hits[0])
	}
	if text := hits[0].Snippet[0].Text; strings.ContainsAny(text, "*`") {
		t.Fatalf("snippet %q, want the words without their markdown marks", text)
	}
}
