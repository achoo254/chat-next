package render

import (
	"fmt"
	"html"
	"regexp"
	"strings"
	"testing"

	"github.com/yuin/goldmark"
	ghtml "github.com/yuin/goldmark/renderer/html"
	xhtml "golang.org/x/net/html"
)

var (
	inertURL = regexp.MustCompile(`^(?:https?://|mailto:|#|/d/|/i/)`)
	inertTag = map[string]bool{}
	// scriptish is a dangerous scheme once the browser decodes the value.
	scriptish = regexp.MustCompile(`(?i)^[\s\x00-\x20]*(?:javascript|vbscript|data):`)
)

func init() {
	for _, t := range strings.Fields("p br hr h1 h2 h3 h4 h5 h6 strong em del sup blockquote ul ol li pre code span div section table thead tbody tr th td details summary nav a img dl dt dd") {
		inertTag[t] = true
	}
}

// inertProblems parses h as a browser would and lists anything that could
// run script, load a resource or navigate somewhere unexpected.
func inertProblems(h string) []string {
	var bad []string
	z := xhtml.NewTokenizer(strings.NewReader(h))
	for {
		tt := z.Next()
		if tt == xhtml.ErrorToken {
			return bad
		}
		if tt != xhtml.StartTagToken && tt != xhtml.SelfClosingTagToken {
			continue
		}
		k := z.Token()
		if !inertTag[k.Data] {
			bad = append(bad, "tag <"+k.Data+">")
		}
		for _, a := range k.Attr {
			if strings.HasPrefix(a.Key, "on") || a.Key == "style" || a.Key == "srcset" || a.Key == "srcdoc" || a.Key == "formaction" {
				bad = append(bad, "attr "+a.Key)
			}
			if scriptish.MatchString(html.UnescapeString(a.Val)) {
				bad = append(bad, "scheme in "+a.Key+"="+a.Val)
			}
			if (a.Key == "href" || a.Key == "src") && !inertURL.MatchString(a.Val) {
				bad = append(bad, "URL "+a.Val)
			}
			if a.Key == "href" && strings.HasPrefix(a.Val, "/") && !sharedTextPath.MatchString(strings.SplitN(a.Val, "#", 2)[0]) {
				bad = append(bad, "internal URL "+a.Val)
			}
		}
	}
}

func assertInert(t *testing.T, name, h string) {
	t.Helper()
	for _, p := range inertProblems(h) {
		t.Errorf("%s: %s in %.300q", name, p, h)
	}
}

// at joins userinfo and host so no literal credential URL sits in source.
const at = "@"

var hostileURLs = []string{
	"javascript:alert(1)", "JaVaScRiPt:alert(1)", "java\tscript:alert(1)", "java&#9;script:alert(1)", "java&Tab;script:alert(1)",
	"java&NewLine;script:alert(1)", "&#106;avascript:alert(1)", "&#x6A;avascript:alert(1)", "&#0000106avascript:alert(1)", "javascript&colon;alert(1)",
	"javascript&#58;alert(1)", "\\javascript:alert(1)", "java\\script:alert(1)", "%6Aavascript:alert(1)", " javascript:alert(1)", "\u0001javascript:alert(1)",
	"&#1;javascript:alert(1)", "\u00a0javascript:alert(1)", "\u200bjavascript:alert(1)", "\ufeffjavascript:alert(1)", "javascript\u00ad:alert(1)",
	"vbscript:msgbox(1)", "data:text/html,<script>alert(1)</script>", "data:text/html;base64,PHNjcmlwdD4=", "data:image/svg+xml,<svg onload=alert(1)>",
	"blob:https://app.example.com/x", "file:///etc/hosts", "ftp://x/y", "intent://x#Intent;end", "view-source:https://x", "//evil.test/x", "\\\\evil.test", "/\\evil.test",
	// userinfo: a link that reads as the app but opens evil.test
	"https://app.example.com" + at + "evil.test/",
	"https:evil.test", "/auth/login", "/d/../auth", "/d/%2e%2e/x", "/d/x/../../auth", "?x=1", "x:y", "http://", "mailto:", "tel:1", "feed:javascript:alert(1)", "javascript://%0aalert(1)",
}

var hostileHTML = []string{
	"<script>alert(1)</script>", "<ScRiPt\n>alert(1)</script>", "<script src=//evil.test/x.js></script>", "<img src=x onerror=alert(1)>", "<svg onload=alert(1)>", "<svg><script>alert(1)</script></svg>",
	"<svg><a xlink:href=javascript:alert(1)><text>x</text></a></svg>", "<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>", "<math href=javascript:alert(1)>x</math>",
	"<iframe srcdoc='<script>alert(1)</script>'></iframe>", "<object data=javascript:alert(1)>", "<embed src=//evil.test>", "<base href=//evil.test/>",
	"<meta http-equiv=refresh content='0;url=//evil.test'>", "<link rel=stylesheet href=//evil.test/x.css>", "<style>@import '//evil.test/x.css'</style>",
	"<form action=//evil.test><button>x</button></form>", "<input autofocus onfocus=alert(1)>", "<details open ontoggle=alert(1)><summary>x</summary>y</details>",
	"<video><source onerror=alert(1)></video>", "<a href=javascript:alert(1)>x</a>", "<a href='&#106;avascript:alert(1)'>x</a>", "<div style='background:url(//evil.test)'>x</div>",
	"<!-- --><script>alert(1)</script> -->", "<![CDATA[<script>alert(1)</script>]]>", "<?php echo 1 ?><script>alert(1)</script>", "<noscript><p title=\"</noscript><img src=x onerror=alert(1)>\">",
	"<template><script>alert(1)</script></template>", "<xmp><p title=\"</xmp><svg/onload=alert(1)>\">", "<plaintext>", "<textarea></textarea><img src=x onerror=alert(1)>",
	"<body onload=alert(1)>", "\x00<script>alert(1)</script>",
}

var hostileMarkdown = []string{
	"[x](https://a.test \"t\\\" onmouseover=alert(1) x=\\\"\")", "[x](https://a.test/\"onmouseover=alert(1))", "![\"onerror=alert(1) x=\"](https://a.test/x.png)",
	"![x](https://a.test/x.png \"'\\\"><script>alert(1)</script>\")",
	"```js\" onmouseover=\"alert(1)\nx\n```", "```\"><script>alert(1)</script>\nx\n```", "```js {onload=alert(1)}\nx\n```", "~~~<svg/onload=alert(1)>\nx\n~~~",
	"[^\"><img src=x onerror=alert(1)>]\n\n[^\"><img src=x onerror=alert(1)>]: note", "[^1]\n\n[^1]: <script>alert(1)</script> [x](javascript:alert(1))",
	"<https://a.test/\"onmouseover=alert(1)>", "https://a.test/\"><script>alert(1)</script>", "www.a.test/\"onmouseover=alert(1)", "a@b.test\"onmouseover=alert(1)",
	"- [x] <img src=x onerror=alert(1)>", "| a\\|<script>alert(1)</script> | b |\n|:-\"onclick=alert(1)-:|---|\n| c | d |", "\\<script>alert(1)\\</script>",
	"&lt;script&gt;alert(1)&lt;/script&gt;", "`<script>alert(1)</script>`", "[a](https://a.test)[b](javascript:alert(1))",
	"[![x](javascript:alert(1))](javascript:alert(1))", "[[\"><script>alert(1)</script>|\"><img src=x onerror=alert(1)>]]", "# <img src=x onerror=alert(1)>",
	"1. **\"><img src=x onerror=alert(1)>** y\n2. **&quot;onmouseover=alert(1)** z",
}

// attackCorpus places every hostile URL and HTML snippet in each position
// the renderer handles: links, images, autolinks, bare URLs, wikilinks,
// table cells, code fences, callouts, step cards, headings.
func attackCorpus() map[string]string {
	m := map[string]string{}
	for i, s := range hostileURLs {
		m[fmt.Sprintf("link-%d", i)] = "[x](" + s + ")"
		m[fmt.Sprintf("linkangle-%d", i)] = "[x](<" + s + ">)"
		m[fmt.Sprintf("linkref-%d", i)] = "[x]\n\n[x]: " + s
		m[fmt.Sprintf("img-%d", i)] = "![x](" + s + ")"
		m[fmt.Sprintf("imgangle-%d", i)] = "![x](<" + s + ">)"
		m[fmt.Sprintf("auto-%d", i)] = "<" + s + ">"
		m[fmt.Sprintf("bare-%d", i)] = "xem " + s + " nhé"
		m[fmt.Sprintf("wiki-%d", i)] = "[[" + s + "|nhãn]]"
	}
	for i, h := range hostileHTML {
		flat := strings.ReplaceAll(h, "\n", " ")
		m[fmt.Sprintf("html-%d", i)] = h
		m[fmt.Sprintf("htmlinline-%d", i)] = "a " + h + " b"
		m[fmt.Sprintf("htmlcell-%d", i)] = "| a | b |\n|---|---|\n| " + flat + " | c |"
		m[fmt.Sprintf("htmlfence-%d", i)] = "```html\n" + h + "\n```"
		m[fmt.Sprintf("htmlmermaid-%d", i)] = "```mermaid\n" + h + "\n```"
		m[fmt.Sprintf("htmlcallout-%d", i)] = "> [!WARNING]\n> " + flat
		m[fmt.Sprintf("htmlstep-%d", i)] = "1. **" + flat + "** x\n2. **\"><img src=x onerror=alert(1)>** y"
		m[fmt.Sprintf("htmlwiki-%d", i)] = "[[" + flat + "]]"
		m[fmt.Sprintf("htmlhead-%d", i)] = "## " + flat + " {onclick=alert(1) #x}"
	}
	for i, h := range hostileMarkdown {
		m[fmt.Sprintf("attr-%d", i)] = h
	}
	return m
}

// hostileResolvers stand for buggy callers: every wikilink and image
// resolves to a script URL, which must still never become a link or image.
var hostileResolvers = Options{
	ResolveWiki:  func(string) (string, bool) { return "javascript:alert(1)", true },
	ResolveImage: func(string) (string, bool) { return "javascript:alert(1)", true },
	ReaderHref:   "javascript:alert(1)",
}

func TestAttackCorpusEveryLayerHolds(t *testing.T) {
	cases := attackCorpus()
	for name, src := range cases {
		raw, err := toHTML(src, "p-", hostileResolvers)
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		assertInert(t, name+" renderer alone", string(raw))
		assertInert(t, name+" renderer+sanitizer", sanitize(raw))
		// The sanitizer alone, fed the hostile text as if the renderer had
		// passed it through unchanged.
		assertInert(t, name+" sanitizer alone", sanitize([]byte(src)))

		doc, err := Document(src, hostileResolvers)
		if err != nil {
			t.Errorf("%s document: %v", name, err)
		}
		for _, s := range doc.Sections {
			assertInert(t, name+" document", string(s.HTML))
		}
		deck, err := Slides(src, "## "+strings.ReplaceAll(src, "\n", " ")+"\n\n"+src, hostileResolvers)
		if err != nil {
			t.Errorf("%s slides: %v", name, err)
		}
		assertInert(t, name+" slides", string(deck))
	}
	t.Logf("cases=%d", len(cases))
}

// TestNegativeControl proves the checks can fail: goldmark with raw HTML on
// must produce hostile output for a good share of the corpus.
func TestNegativeControl(t *testing.T) {
	bad := 0
	for _, src := range attackCorpus() {
		var b strings.Builder
		if err := goldmark.New(goldmark.WithRendererOptions(ghtml.WithUnsafe())).Convert([]byte(src), &b); err != nil {
			t.Fatal(err)
		}
		if len(inertProblems(b.String())) > 0 {
			bad++
		}
	}
	if bad < 50 {
		t.Fatalf("only %d hostile outputs: the corpus proves nothing", bad)
	}
	t.Logf("goldmark WithUnsafe: hostile outputs=%d", bad)
}

func TestClassifyURL(t *testing.T) {
	const doc = "/d/0f8fad5b-d9cb-469f-a165-70867728950e"
	for _, tc := range []struct {
		raw      string
		external bool
		ok       bool
	}{
		{"https://example.com/a?b=1#c", true, true},
		{"HTTP://example.com", true, true},
		{"mailto:a@example.com", true, true},
		{"#tong-quan", false, true},
		{doc, false, true},
		{doc + "#muc", false, true},
		{doc + "/present", false, true},
		{doc + "?x=1", false, false},
		{doc + "/edit", false, false},
		{"/d/not-a-uuid", false, false},
		{"/auth/login", false, false},
		{"/i/abc", false, false},
	} {
		_, ext, ok := classifyURL(tc.raw)
		if ok != tc.ok || ext != tc.external {
			t.Errorf("classifyURL(%q) = external %v ok %v, want %v %v", tc.raw, ext, ok, tc.external, tc.ok)
		}
	}
	for _, raw := range hostileURLs {
		if _, _, ok := classifyURL(html.UnescapeString(raw)); ok {
			t.Errorf("classifyURL accepted %q", raw)
		}
	}
}
