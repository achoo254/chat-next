package kb

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
)

// searchIDs runs a search of v and returns the ids found, in order.
func (f *fixture) searchIDs(v Viewer, q string, sc SearchScope) []string {
	f.t.Helper()
	page, err := f.svc.Search(context.Background(), v, SearchRequest{Query: q, Scope: sc})
	if err != nil {
		f.t.Fatalf("search %q: %v", q, err)
	}
	ids := make([]string, len(page.Hits))
	for i, h := range page.Hits {
		ids[i] = h.Document.ID
	}
	return ids
}

// docIn creates a note of owner on a shelf.
func (f *fixture) docIn(owner int64, sc Scope, title, markdown string) Document {
	f.t.Helper()
	d, err := f.svc.CreateDocument(context.Background(), Viewer{owner}, NewDocument{Title: title, Markdown: markdown, Kind: "note", Lang: "vi", Scope: sc}, "")
	if err != nil {
		f.t.Fatal(err)
	}
	return d
}

// Nothing of anyone else's document comes back from a search: not in the
// hits, the excerpts or the suggestion, whether it is private or public.
func TestSearchReturnsOnlyOwnDocuments(t *testing.T) {
	f := open(t)
	mine := f.doc(f.owner, "Ghi chú", "zprobe của tôi")
	f.doc(f.other, "Bí mật", "zprobe zsecretother riêng tư")
	public := f.doc(f.other, "Công khai", "zprobe zpublicother")
	f.publish(public.ID)

	got := f.searchIDs(Viewer{f.owner}, "zprobe", SearchAll)
	if !slices.Equal(got, []string{mine.ID}) {
		t.Fatalf("owner found %v, want only %s", got, mine.ID)
	}
	if got := f.searchIDs(Viewer{f.other}, "zprobe", SearchAll); slices.Contains(got, mine.ID) || len(got) != 2 {
		t.Fatalf("other found %v", got)
	}
	// The operator has no exception.
	if got := f.searchIDs(Viewer{f.operator}, "zprobe", SearchAll); len(got) != 0 {
		t.Fatalf("operator found %v", got)
	}
	page, err := f.svc.Search(context.Background(), Viewer{f.owner}, SearchRequest{Query: "zsecretother", Scope: SearchAll})
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(page)
	if len(page.Hits) != 0 || strings.Contains(string(b), "zsecretother") {
		t.Fatalf("another user's private word leaked: %s", b)
	}
	if _, err := f.svc.Search(context.Background(), Guest, SearchRequest{Query: "zprobe"}); err == nil {
		t.Fatal("a guest searched")
	}
	// A document in the trash, or of an account being deleted, is not found.
	if _, err := f.svc.TrashDocument(context.Background(), Viewer{f.owner}, mine.ID, ""); err != nil {
		t.Fatal(err)
	}
	if got := f.searchIDs(Viewer{f.owner}, "zprobe", SearchAll); len(got) != 0 {
		t.Fatalf("found in the trash: %v", got)
	}
}

// "Của tôi" (the default) never holds library documents; the library
// scope finds them, and "all" both.
func TestSearchScopes(t *testing.T) {
	f := open(t)
	personal := f.docIn(f.owner, ScopePersonal, "A", "zshelf cá nhân")
	var library []string
	for i := range 5 {
		library = append(library, f.docIn(f.owner, ScopeLibrary, fmt.Sprintf("Thư viện %d", i), "zshelf thư viện").ID)
	}
	if got := f.searchIDs(Viewer{f.owner}, "zshelf", ""); !slices.Equal(got, []string{personal.ID}) {
		t.Fatalf("default scope found %v", got)
	}
	got := f.searchIDs(Viewer{f.owner}, "zshelf", SearchLibrary)
	slices.Sort(got)
	slices.Sort(library)
	if !slices.Equal(got, library) {
		t.Fatalf("library found %v", got)
	}
	if got := f.searchIDs(Viewer{f.owner}, "zshelf", SearchAll); len(got) != 6 {
		t.Fatalf("all found %d", len(got))
	}
	if _, err := f.svc.Search(context.Background(), Viewer{f.owner}, SearchRequest{Query: "x", Scope: "others"}); err == nil {
		t.Fatal("an unknown scope was taken")
	}
}

// Words match with or without accents; the passage with the accents as
// typed ranks first, judged per passage, not per document; the excerpt
// marks the words found by their folded form.
func TestSearchAccentsAndExcerpt(t *testing.T) {
	f := open(t)
	me := Viewer{f.owner}
	exact := f.doc(f.owner, "Một", "Cấu hình mạng zprobe cho máy chủ.")
	// "mạng" elsewhere in the document must not lift it above the exact one.
	loose := f.doc(f.owner, "Hai", "Cau hinh mang zprobe.\n\n## Khác\n\nmạng ở chỗ khác hoàn toàn")
	other := f.doc(f.owner, "Ba", "Màng lọc zprobe.")

	got := f.searchIDs(me, "mạng zprobe", "")
	if len(got) != 3 || got[0] != exact.ID {
		t.Fatalf("mạng zprobe: %v (exact %s, loose %s)", got, exact.ID, loose.ID)
	}
	if got := f.searchIDs(me, "mang zprobe", ""); len(got) != 3 {
		t.Fatalf("mang zprobe found %d of 3", len(got))
	}
	if got := f.searchIDs(me, "màng", ""); len(got) == 0 || got[0] != other.ID {
		t.Fatalf("màng: %v", got)
	}
	// Typing: the last word is a prefix.
	if got := f.searchIDs(me, "cau hinh zpro", ""); len(got) != 2 {
		t.Fatalf("prefix found %v", got)
	}
	page, err := f.svc.Search(context.Background(), me, SearchRequest{Query: "cau hinh mang"})
	if err != nil {
		t.Fatal(err)
	}
	var marked strings.Builder
	for _, h := range page.Hits {
		if h.Document.ID != exact.ID {
			continue
		}
		for _, p := range h.Snippet {
			if p.Match {
				marked.WriteString("[" + p.Text + "]")
			} else {
				marked.WriteString(p.Text)
			}
		}
		if h.Anchor != "tong-quan" {
			t.Fatalf("anchor %q", h.Anchor)
		}
	}
	if got := marked.String(); got != "[Cấu] [hình] [mạng] zprobe cho máy chủ." {
		t.Fatalf("marked %q", got)
	}
}

// A document whose words pass the size limit of one tsvector is stored and
// indexed in parts; nothing fails, and a word in a later part is found.
func TestSearchLargeVocabulary(t *testing.T) {
	f := open(t)
	d := f.doc(f.owner, "Mã", "đầu")
	var b strings.Builder
	for i := range 60_000 {
		fmt.Fprintf(&b, "zcode%07dqwertyui ", i)
	}
	// Written as an import writes, past the editor's bound; the index
	// catches up in housekeeping.
	f.exec(`INSERT INTO kb.versions (id, document_id, version, title, markdown, author_id, via, content_hash)
		VALUES ($1, $2, 2, 'Mã', $3, $4, 'import', $5)`, newUUID(), d.ID, b.String(), f.owner, contentHash(b.String()))
	if n, err := f.svc.IndexStale(context.Background()); err != nil || n != 1 {
		t.Fatalf("index stale: %d %v", n, err)
	}
	if n := f.count(`SELECT count(*) FROM kb.search_parts WHERE document_id = $1`, d.ID); n < 2 {
		t.Fatalf("%d parts", n)
	}
	if got := f.searchIDs(Viewer{f.owner}, "zcode0059999qwertyui", ""); !slices.Equal(got, []string{d.ID}) {
		t.Fatalf("last code found %v", got)
	}
	if n, err := f.svc.IndexStale(context.Background()); err != nil || n != 0 {
		t.Fatalf("indexed again: %d %v", n, err)
	}
}

func TestVectorParts(t *testing.T) {
	v := newVector()
	var words []string
	for i := range 200_000 {
		words = append(words, fmt.Sprintf("w%010d", i))
	}
	v.add(words, weightBody)
	parts, truncated := v.parts()
	if !truncated || len(parts) != maxParts {
		t.Fatalf("%d parts, truncated %t", len(parts), truncated)
	}
	for _, p := range parts {
		if len(p) > 1<<20 {
			t.Fatalf("a part of %d bytes", len(p))
		}
	}
	small := newVector()
	small.add([]string{"a", "it's", `b\c`}, weightTitle)
	if got, _ := small.parts(); len(got) != 1 || got[0] != `'a':1A 'it''s':2A 'b\\c':3A` {
		t.Fatalf("literal %q", got)
	}
}

// Passages keep the anchors of the previous knowledge base.
func TestChunkAnchors(t *testing.T) {
	md := "Mở đầu\n\n## Ví dụ\n\nmột\n\n## Ví dụ\n\nhai\n\n## Ví dụ 2\n\nba\n\n```\n## không phải tiêu đề\n```\n\n## Bước 2 — Gửi ARP Request\n\nbốn\n\n## Trống"
	var anchors []string
	for _, c := range chunksOf(md, "vi") {
		anchors = append(anchors, c.anchor)
	}
	want := []string{"tong-quan", "vi-du", "vi-du-2", "vi-du-2-2", "buoc-2-gui-arp-request"}
	if !slices.Equal(anchors, want) {
		t.Fatalf("anchors %v, want %v", anchors, want)
	}
	long := strings.Repeat("đoạn văn dài. ", 400) + "\n\n" + strings.Repeat("đoạn hai. ", 400)
	cs := chunksOf("## Dài\n\n"+long, "vi")
	if len(cs) < 2 || cs[1].anchor != "dai--2" {
		t.Fatalf("long section: %d chunks", len(cs))
	}
}

// "Did you mean" offers only words of public documents that are not
// hidden from AI, in the trash, shared only by link or AI memories; a
// document that stops being public stops counting at once.
func TestSuggestOnlyFromPublicDocuments(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	pub := f.doc(f.other, "Công khai", "postgres database server")
	f.publish(pub.ID)
	f.doc(f.other, "Riêng", "kubernetes zprivateword")
	link := f.doc(f.other, "Link", "zlinkonlyword")
	f.exec(`INSERT INTO kb.share_links (id, document_id, token_hash, created_by) VALUES ($1, $2, $3, $4)`,
		newUUID(), link.ID, strings.Repeat("a", 64), f.other)
	trashed := f.doc(f.other, "Thùng rác", "ztrashedword")
	f.publish(trashed.ID)
	if _, err := f.svc.TrashDocument(ctx, Viewer{f.other}, trashed.ID, ""); err != nil {
		t.Fatal(err)
	}
	hidden := f.doc(f.other, "Ẩn", "zhiddenword")
	f.publish(hidden.ID)
	if _, err := f.svc.SetDocumentHiddenFromAI(ctx, Viewer{f.other}, hidden.ID, true, ""); err != nil {
		t.Fatal(err)
	}
	coll := f.hiddenCollection(f.other, "Ẩn")
	inColl := f.doc(f.other, "Trong", "zcollectionword")
	f.publish(inColl.ID)
	if _, err := f.svc.MoveDocument(ctx, Viewer{f.other}, inColl.ID, Placement{CollectionID: coll.ID}, ""); err != nil {
		t.Fatal(err)
	}
	f.exec(`INSERT INTO kb.collections (id, tenant_id, owner_id, name, purpose) VALUES ($1, $2, $3, 'Trí nhớ', 'memory')`, newUUID(), tenant, f.other)
	mem := f.doc(f.other, "Nhớ", "zmemoryword")
	f.publish(mem.ID)
	f.exec(`UPDATE kb.documents SET collection_id = (SELECT id FROM kb.collections WHERE purpose = 'memory' AND owner_id = $2) WHERE id = $1`, mem.ID, f.other)

	suggestion := func(q string) string {
		t.Helper()
		page, err := f.svc.Search(ctx, me, SearchRequest{Query: q, Scope: SearchAll})
		if err != nil {
			t.Fatal(err)
		}
		return page.Suggestion
	}
	if got := suggestion("postgers"); got != "postgres" {
		t.Fatalf("postgers: %q", got)
	}
	if got := suggestion("databse servr"); got != "database server" {
		t.Fatalf("databse servr: %q", got)
	}
	for _, q := range []string{"kubernetse", "zprivatewrd", "zlinkonlywrd", "ztrashedwrd", "zhiddenwrd", "zcollectionwrd", "zmemorywrd"} {
		if got := suggestion(q); got != "" {
			t.Errorf("%s suggested %q", q, got)
		}
	}
	// No longer public: gone with the change.
	f.exec(`UPDATE kb.documents SET is_public = false WHERE id = $1`, pub.ID)
	if got := suggestion("postgers"); got != "" {
		t.Fatalf("after unpublishing: %q", got)
	}
	// The owner's own match suppresses a suggestion; it is only offered
	// when nothing matched.
	f.publish(pub.ID)
	f.doc(f.owner, "Của tôi", "postgers viết sai")
	if got := suggestion("postgers"); got != "" {
		t.Fatalf("suggested although something matched: %q", got)
	}
}

func TestEditDistance(t *testing.T) {
	for _, c := range []struct {
		a, b string
		want int
	}{{"postgers", "postgres", 1}, {"servr", "server", 1}, {"kitten", "sitting", 3}, {"", "abc", 3}} {
		if got := editDistance(c.a, c.b); got != c.want {
			t.Errorf("%s/%s: %d", c.a, c.b, got)
		}
	}
}

// An excerpt shows words, not the Markdown marks around them; a word that
// holds an underscore stays whole.
func TestSnippetDropsMarkdownMarks(t *testing.T) {
	parts := snippet("1. **Giao thức ARP** · Thử lab\n2. **Giao thức DHCP** cấp `snake_case` __init__ ~~cũ~~\n# Tiêu đề", []string{"dhcp"})
	var text strings.Builder
	marked := ""
	for _, p := range parts {
		text.WriteString(p.Text)
		if p.Match {
			marked += p.Text
		}
	}
	got := text.String()
	for _, mark := range []string{"**", "~~", "`", "# "} {
		if strings.Contains(got, mark) {
			t.Errorf("excerpt %q keeps %q", got, mark)
		}
	}
	for _, word := range []string{"Giao thức DHCP", "snake_case", "__init__", "cũ", "Tiêu đề"} {
		if !strings.Contains(got, word) {
			t.Errorf("excerpt %q lost %q", got, word)
		}
	}
	if marked != "DHCP" {
		t.Errorf("marked %q, want DHCP", marked)
	}
}

// A query of several words that finds few documents with every word also
// lists, apart, the viewer's documents with at least half of its words,
// most words first, marking the words they hold; never anyone else's, nor
// one already among the hits, nor on a later page or for AI.
func TestSearchNearGroup(t *testing.T) {
	f := open(t)
	all := f.doc(f.owner, "Đủ", "zalpha zbeta zgamma")
	two := f.doc(f.owner, "Hai từ", "zalpha zbeta khác")
	one := f.doc(f.owner, "Một từ", "zalpha thôi")
	f.doc(f.other, "Của người khác", "zalpha zbeta")
	ctx := context.Background()

	page, err := f.svc.Search(ctx, Viewer{f.owner}, SearchRequest{Query: "zalpha zbeta zgamma", Scope: SearchAll})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Hits) != 1 || page.Hits[0].Document.ID != all.ID {
		t.Fatalf("hits %v", page.Hits)
	}
	if len(page.Near) != 1 || page.Near[0].Document.ID != two.ID {
		t.Fatalf("near %+v, want only %s (two of three words; %s has one)", page.Near, two.ID, one.ID)
	}
	var marked []string
	for _, p := range page.Near[0].Snippet {
		if p.Match {
			marked = append(marked, p.Text)
		}
	}
	if !slices.Equal(marked, []string{"zalpha", "zbeta"}) {
		t.Fatalf("near excerpt marks %v", marked)
	}

	// Two words: half is one, so the one-word document comes too, after
	// none with both since both-word documents are hits.
	page, err = f.svc.Search(ctx, Viewer{f.owner}, SearchRequest{Query: "zgamma zalpha", Scope: SearchAll})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Hits) != 1 || len(page.Near) != 2 {
		t.Fatalf("two words: %d hits, %d near", len(page.Hits), len(page.Near))
	}

	// One word, or a later page: no near group.
	if page, _ = f.svc.Search(ctx, Viewer{f.owner}, SearchRequest{Query: "zalpha", Scope: SearchAll}); len(page.Near) != 0 {
		t.Fatalf("one word has a near group: %v", page.Near)
	}
	if page, _ = f.svc.Search(ctx, Viewer{f.owner}, SearchRequest{Query: "zalpha zbeta zgamma", Scope: SearchAll, Offset: 1}); len(page.Near) != 0 {
		t.Fatalf("a later page has a near group")
	}
	// Enough hits: no near group.
	for i := range nearBelow {
		f.doc(f.owner, fmt.Sprintf("Thêm %d", i), "zalpha zbeta zgamma")
	}
	if page, _ = f.svc.Search(ctx, Viewer{f.owner}, SearchRequest{Query: "zalpha zbeta zgamma", Scope: SearchAll}); len(page.Near) != 0 {
		t.Fatalf("near group beside %d hits", len(page.Hits))
	}
}

func TestNearNeed(t *testing.T) {
	for n, want := range map[int]int{0: 0, 1: 0, 2: 1, 3: 2, 4: 2, 5: 3, 8: 4} {
		if got := nearNeed(n); got != want {
			t.Errorf("nearNeed(%d) = %d, want %d", n, got, want)
		}
	}
}
