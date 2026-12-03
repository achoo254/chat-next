package share

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

// descriptionLimit is how many characters a meta description keeps, about
// what a search result shows.
const descriptionLimit = 160

var (
	// mdLink keeps a link's or image's text: [text](url), ![alt](url).
	mdLink = regexp.MustCompile(`!?\[([^\]]*)\]\([^)]*\)`)
	// wikiLink keeps the label of [[target|label]] or the target.
	wikiLink = regexp.MustCompile(`\[\[(?:[^\]|]*\|)?([^\]]*)\]\]`)
	// mdMarks are emphasis, code and strike marks.
	mdMarks = regexp.MustCompile("[*_`~]+")
	spaces  = regexp.MustCompile(`\s+`)
)

// describe is the meta description of a document: its first paragraph of
// prose (not a heading, list, quote, table, code or directive block, or
// rule), as plain text, cut at a word near descriptionLimit
// characters. Empty when the text has none. The template escapes it.
func describe(markdown string) string {
	inCode := false
	var para []string
	for _, line := range strings.Split(markdown, "\n") {
		t := strings.TrimSpace(line)
		// Code blocks and ::: directive blocks (callouts, steps) are skipped whole.
		if strings.HasPrefix(t, "```") || strings.HasPrefix(t, "~~~") || strings.HasPrefix(t, ":::") {
			inCode = !inCode
			if len(para) > 0 {
				break
			}
			continue
		}
		if inCode {
			continue
		}
		if t == "" {
			if len(para) > 0 {
				break
			}
			continue
		}
		if !prose(t) {
			if len(para) > 0 {
				break
			}
			continue
		}
		para = append(para, t)
	}
	text := strings.Join(para, " ")
	text = mdLink.ReplaceAllString(text, "$1")
	text = wikiLink.ReplaceAllString(text, "$1")
	text = mdMarks.ReplaceAllString(text, "")
	text = strings.TrimSpace(spaces.ReplaceAllString(text, " "))
	if utf8.RuneCountInString(text) <= descriptionLimit {
		return text
	}
	runes := []rune(text)[:descriptionLimit]
	cut := string(runes)
	if i := strings.LastIndex(cut, " "); i > descriptionLimit/2 {
		cut = cut[:i]
	}
	return strings.TrimRight(cut, " ,.;:-–") + "…"
}

// prose reports whether a trimmed line can open or continue a paragraph.
func prose(t string) bool {
	switch {
	case strings.HasPrefix(t, "#"), strings.HasPrefix(t, ">"), strings.HasPrefix(t, "|"),
		strings.HasPrefix(t, "- "), strings.HasPrefix(t, "* "), strings.HasPrefix(t, "+ "),
		strings.HasPrefix(t, "<"), strings.HasPrefix(t, "!["),
		t == "---", t == "***", t == "___":
		return false
	}
	// An ordered list item: digits then ". " or ") ".
	i := 0
	for i < len(t) && t[i] >= '0' && t[i] <= '9' {
		i++
	}
	if i > 0 && i+1 < len(t) && (t[i] == '.' || t[i] == ')') && t[i+1] == ' ' {
		return false
	}
	return true
}
