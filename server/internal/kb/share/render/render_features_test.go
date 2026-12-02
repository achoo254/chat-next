package render

import (
	"errors"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

const sharedDoc = "/d/00000000-0000-4000-8000-000000000001"

// featureText exercises every kind of content the KB stores, plus the ones
// its editor can make.
const featureText = "# Tiêu đề bị bỏ\n\n" +
	"> [!TLDR]\n> - Ý một\n> - Ý hai\n\n" +
	"Mở đầu với [[Bài đã chia sẻ]], [[Bài riêng tư]] và [[Bài đã chia sẻ|nhãn riêng]].\n\n" +
	"## Cài đặt\n\n" +
	"> [!WARNING]\n> Cẩn thận.\n\n" +
	"1. **Bước 1:** tải về\n2. **Dựng** máy\n\n" +
	"```bash\necho \"xin chào\" | grep x\n```\n\n" +
	"```mermaid\ngraph TD; A-->B\n```\n\n" +
	"| Tên | Số |\n|:--|--:|\n| a | 1 |\n\n" +
	"- [x] xong\n- [ ] chưa\n\n" +
	"~~bỏ~~ và chú thích[^1].\n\n[^1]: Ghi chú.\n\n" +
	"![ảnh có vé](/api/files/ok) ![ảnh ngoài](https://evil.test/track.png)\n\n" +
	"$$E = mc^2$$\n\n" +
	"Xem https://example.com/a và [link](https://example.com/b).\n\n" +
	"## Cài đặt\n\nLặp tên mục, cũng có chú thích[^1].\n\n[^1]: Ghi chú khác.\n"

var featureOptions = Options{
	ResolveWiki: func(title string) (string, bool) {
		if title == "Bài đã chia sẻ" {
			return sharedDoc, true
		}
		return "", false
	},
	ResolveImage: func(src string) (string, bool) {
		if src == "/api/files/ok" {
			return "/i/ticket123", true
		}
		return "", false
	},
	ReaderHref: sharedDoc,
}

func TestDocumentFeatures(t *testing.T) {
	doc, err := Document(featureText, featureOptions)
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	var all strings.Builder
	for _, s := range doc.Sections {
		ids = append(ids, s.ID)
		all.WriteString(string(s.HTML))
		assertInert(t, s.ID, string(s.HTML))
	}
	if got := strings.Join(ids, ","); got != "tong-quan,cai-dat,cai-dat-2" {
		t.Fatalf("section ids = %s", got)
	}
	if doc.Sections[1].Title != "Cài đặt" || doc.Sections[0].Title != "" {
		t.Errorf("titles = %q, %q", doc.Sections[0].Title, doc.Sections[1].Title)
	}
	h := all.String()
	for _, want := range []string{
		`class="callout tldr"`, `class="callout" role="note"`, `<ol class="steps">`, `data-mark="1"`, `data-mark="D"`,
		`<a href="` + sharedDoc + `" class="wikilink">Bài đã chia sẻ</a>`, `class="wikilink">nhãn riêng</a>`, "Bài riêng tư",
		`<pre tabindex="0" class="chroma">`, `<table>`, `align="right"`, "task-done", "<del>", `class="diagram"`,
		`src="/i/ticket123"`, `<span class="img-missing">ảnh ngoài</span>`, "$$E = mc^2$$",
		`href="https://example.com/a" rel="ugc nofollow noopener noreferrer" target="_blank"`,
		`id="cai-dat-fn:1"`, `id="cai-dat-2-fn:1"`, `href="#cai-dat-2-fnref:1"`,
	} {
		if !strings.Contains(h, want) {
			t.Errorf("missing %q", want)
		}
	}
	for _, bad := range []string{"[[", "evil.test", "Tiêu đề bị bỏ", "style="} {
		if strings.Contains(h, bad) {
			t.Errorf("unexpected %q", bad)
		}
	}
}

func TestDocumentFootnoteIDsUnique(t *testing.T) {
	doc, err := Document(featureText, featureOptions)
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	idAttr := regexp.MustCompile(`id="([^"]+)"`)
	for _, s := range doc.Sections {
		for _, m := range idAttr.FindAllStringSubmatch(string(s.HTML), -1) {
			if seen[m[1]] {
				t.Errorf("id %q repeated", m[1])
			}
			seen[m[1]] = true
		}
	}
}

func TestSlidesStructure(t *testing.T) {
	deck, err := Slides(`Tiêu "đề" <b>`, featureText, featureOptions)
	if err != nil {
		t.Fatal(err)
	}
	h := string(deck)
	assertInert(t, "deck", h)
	kinds := regexp.MustCompile(`<section class="slide" id="(\d+)"><div class="slide-in k-([a-z-]+)">`).FindAllStringSubmatch(h, -1)
	var order []string
	for i, k := range kinds {
		if k[1] != strconv.Itoa(i+1) {
			t.Fatalf("slide %d has id %s", i+1, k[1])
		}
		order = append(order, k[2])
	}
	want := "cover,tldr,toc,text,section,warning,step,step,code,code,table-cards,bullets,text,text,text,text,text,section,text,text,end"
	if got := strings.Join(order, ","); got != want {
		t.Errorf("slide kinds\n got %s\nwant %s", got, want)
	}
	for _, s := range []string{
		`<h2>Tiêu &#34;đề&#34; &lt;b&gt;</h2>`, `<a href="#5">Cài đặt</a>`, `<a href="#18">Cài đặt</a>`,
		`<a href="#2" aria-label="Slide sau">→</a>`, `<span>1 / 21</span>`, `<a href="#20" aria-label="Slide trước">←</a>`,
	} {
		if !strings.Contains(h, s) {
			t.Errorf("deck missing %q", s)
		}
	}
	if strings.Contains(h, `href="#22"`) || strings.Contains(h, `href="#0"`) {
		t.Error("navigation past the ends")
	}
}

func TestSlidesWideTableLinksToReader(t *testing.T) {
	md := "## Bảng\n\n| a | b | c | d |\n|---|---|---|---|\n| 1 | 2 | 3 | 4 |\n"
	deck, err := Slides("t", md, Options{ReaderHref: sharedDoc})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(deck), `<a href="`+sharedDoc+`#bang">Xem bảng trong bài đọc</a>`) {
		t.Errorf("no link back to the reader in %s", deck)
	}
	deck, err = Slides("t", md, Options{ReaderHref: "https://evil.test"})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(deck), "evil.test") {
		t.Error("external reader href used")
	}
}

func TestLabelsOverride(t *testing.T) {
	doc, err := Document("```mermaid\nA\n```\n\n- [x] a", Options{Labels: Labels{Diagram: "Diagram", TaskDone: "done"}})
	if err != nil {
		t.Fatal(err)
	}
	h := string(doc.Sections[0].HTML)
	if !strings.Contains(h, "<summary>Diagram</summary>") || !strings.Contains(h, `aria-label="done"`) {
		t.Errorf("labels not applied: %s", h)
	}
}

func TestRefusedIsErrRefused(t *testing.T) {
	big := strings.Repeat("a", maxBytes+1)
	if _, err := Document(big, Options{}); !errors.Is(err, ErrRefused) {
		t.Errorf("too big: Document err = %v", err)
	}
	if _, err := Slides("t", big, Options{}); !errors.Is(err, ErrRefused) {
		t.Errorf("too big: Slides err = %v", err)
	}
	deep := nestedList(70)
	if _, err := Document(deep, Options{}); !errors.Is(err, ErrRefused) {
		t.Errorf("too deep: Document err = %v", err)
	}
	// The deck reads nested lists level by level and turns everything past
	// maxNesting into text, so no fragment it parses is deep.
	deck, err := Slides("t", deep, Options{})
	if err != nil {
		t.Fatalf("too deep: Slides err = %v", err)
	}
	assertInert(t, "deep deck", string(deck))
}

func TestCodeCSSUsesClasses(t *testing.T) {
	css, err := CodeCSS()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(css, ".chroma") || !strings.Contains(css, ".kd") {
		t.Errorf("unexpected CSS: %.200s", css)
	}
}

// nestedList is a list nested levels deep, one level per line: each line
// passes the preflight, the tree does not pass the depth bound.
func nestedList(levels int) string {
	var b strings.Builder
	for i := range levels {
		b.WriteString(strings.Repeat("  ", i) + "- a\n")
	}
	return b.String()
}
