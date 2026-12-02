package render

import (
	"bytes"
	"regexp"

	"github.com/microcosm-cc/bluemonday"
)

// sanitizePolicy is the second layer: the elements and attributes the
// renderer emits, and nothing else. It must hold on its own even if the
// renderer let hostile markup through.
var sanitizePolicy = newSanitizePolicy()

func newSanitizePolicy() *bluemonday.Policy {
	p := bluemonday.NewPolicy()
	p.AllowElements("p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "strong", "em", "del", "sup",
		"blockquote", "ul", "ol", "li", "pre", "code", "span", "div", "table", "thead", "tbody", "tr", "th", "td",
		"details", "summary", "a", "dl", "dt", "dd")
	p.AllowAttrs("class").Matching(regexp.MustCompile(`^[a-z0-9 -]{1,40}$`)).
		OnElements("span", "div", "pre", "ol", "a", "p", "sup", "li", "details")
	// Footnote ids carry the section prefix: <anchor>-fn:1, <anchor>-fnref:1.
	p.AllowAttrs("id").Matching(regexp.MustCompile(`^(?:[a-z0-9-]{1,100}-)?fn(?:ref)?\d*:\d+$`)).OnElements("li", "sup")
	p.AllowAttrs("role").Matching(regexp.MustCompile(`^(?:note|img|doc-[a-z]+)$`)).OnElements("div", "span", "a", "sup")
	p.AllowAttrs("aria-label").OnElements("div", "span")
	p.AllowAttrs("aria-hidden").Matching(regexp.MustCompile(`^true$`)).OnElements("p", "span")
	p.AllowAttrs("tabindex").Matching(regexp.MustCompile(`^0$`)).OnElements("pre")
	p.AllowAttrs("data-mark").Matching(regexp.MustCompile(`^.{1,4}$`)).OnElements("li")
	p.AllowAttrs("start").Matching(bluemonday.Integer).OnElements("ol")
	p.AllowAttrs("align").Matching(regexp.MustCompile(`^(?:left|right|center)$`)).OnElements("td", "th")
	p.AllowAttrs("href").OnElements("a")
	p.AllowAttrs("rel").Matching(regexp.MustCompile(`^` + externalRel + `$`)).OnElements("a")
	p.AllowAttrs("target").Matching(regexp.MustCompile(`^_blank$`)).OnElements("a")
	p.AllowAttrs("src").Matching(imageURLPattern).OnElements("img")
	p.AllowAttrs("alt").OnElements("img")
	p.AllowAttrs("loading").Matching(regexp.MustCompile(`^lazy$`)).OnElements("img")
	p.RequireParseableURLs(true)
	p.AllowRelativeURLs(true)
	p.AllowURLSchemes("http", "https", "mailto")
	return p
}

// sanitize runs the second layer over rendered HTML.
func sanitize(h []byte) string {
	return sanitizePolicy.SanitizeReader(bytes.NewReader(h)).String()
}
