package kb

import (
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

// Passages follow the rules of the previous knowledge base, so links to a
// passage (#anchor) and citations keep landing where they did: a passage per
// ## or ### heading (never inside a fenced code block), its anchor the
// heading as a slug made unique within the document; the text before the
// first heading is the overview. A section longer than maxChunkChars is cut
// at paragraph breaks into parts anchored <anchor>--2, <anchor>--3 (a slug
// never holds "--", so these never collide with a heading's anchor).
const (
	maxChunkChars  = 4_000
	maxAnchorChars = 80
)

// overviewAnchor is the anchor of the text before the first heading.
var overviewAnchor = map[string]string{"vi": "tong-quan", "en": "overview"}

// chunk is one passage of a document.
type chunk struct {
	anchor  string
	heading string
	body    string
}

var (
	slugDrop    = regexp.MustCompile("[`*_\\[\\]()]")
	slugNonWord = regexp.MustCompile(`[^a-z0-9]+`)
	fenceLine   = regexp.MustCompile("^\\s*(`{3,}|~{3,})")
	headingLine = regexp.MustCompile(`^(#{1,3})\s+(.+?)\s*#*\s*$`)
	mdEscape    = regexp.MustCompile(`\\([\\` + "`" + `*_{}\[\]()#+\-.!])`)
	blankRuns   = regexp.MustCompile(`\n{3,}`)
)

// slugify turns "Bước 2 — Gửi ARP Request" into "buoc-2-gui-arp-request".
func slugify(text string) string {
	s := norm.NFD.String(text)
	s = strings.Map(func(r rune) rune {
		switch {
		case r >= 0x300 && r <= 0x36f:
			return -1
		case r == 'đ' || r == 'Đ':
			return 'd'
		}
		return unicode.ToLower(r)
	}, s)
	s = slugDrop.ReplaceAllString(s, "")
	s = slugNonWord.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-")
	if len(s) > maxAnchorChars {
		s = s[:maxAnchorChars]
	}
	return strings.TrimRight(s, "-")
}

// section is the text under one heading (or the overview).
type section struct {
	anchor, heading, text string
	// headingOnly: the section is its heading line and nothing more.
	headingOnly bool
}

// splitSections cuts markdown at its ## and ### headings. A # line is the
// document's title, not text.
func splitSections(markdown, overview string) []section {
	var out []section
	used := map[string]int{overview: 1}
	taken := map[string]bool{overview: true}
	unique := func(base string) string {
		seen := used[base]
		used[base] = seen + 1
		n := seen + 1
		candidate := base
		if seen > 0 {
			candidate = base + "-" + strconv.Itoa(n)
		}
		for taken[candidate] {
			n++
			candidate = base + "-" + strconv.Itoa(n)
		}
		taken[candidate] = true
		return candidate
	}
	cur := section{anchor: overview}
	var lines []string
	hasHeadingLine := false
	flush := func() {
		text := strings.TrimSpace(strings.Join(lines, "\n"))
		if text == "" && cur.heading == "" {
			return
		}
		cur.headingOnly = hasHeadingLine && text == ""
		if text == "" {
			text = cur.heading
		}
		cur.text = text
		out = append(out, cur)
	}
	fence := ""
	for _, line := range strings.Split(markdown, "\n") {
		if m := fenceLine.FindStringSubmatch(line); m != nil {
			marker := m[1]
			switch {
			case fence == "":
				fence = marker
			case marker[0] == fence[0] && len(marker) >= len(fence) && strings.TrimSpace(line) == marker:
				fence = ""
			}
			lines = append(lines, line)
			continue
		}
		if fence == "" {
			if h := headingLine.FindStringSubmatch(line); h != nil {
				if len(h[1]) == 1 {
					continue
				}
				flush()
				title := mdEscape.ReplaceAllString(h[2], "$1")
				base := slugify(title)
				if base == "" {
					base = "muc"
				}
				cur = section{anchor: unique(base), heading: title}
				lines = nil
				hasHeadingLine = true
				continue
			}
		}
		lines = append(lines, line)
	}
	flush()
	return out
}

// cutText cuts text into runs of at most max characters, at separator when
// it can, else anywhere.
func cutText(text, separator string, max int) []string {
	if utf8.RuneCountInString(text) <= max {
		return []string{text}
	}
	if separator == "" {
		var runs []string
		r := []rune(text)
		for start := 0; start < len(r); start += max {
			runs = append(runs, string(r[start:min(start+max, len(r))]))
		}
		return runs
	}
	next := ""
	if separator == "\n\n" {
		next = "\n"
	}
	var out []string
	for _, part := range strings.Split(text, separator) {
		out = append(out, cutText(part, next, max)...)
	}
	return out
}

// pieces packs the paragraphs of text into pieces of at most max
// characters.
func pieces(text string, max int) []string {
	var out []string
	cur := ""
	for _, unit := range cutText(blankRuns.ReplaceAllString(text, "\n\n"), "\n\n", max) {
		if cur != "" && utf8.RuneCountInString(cur)+utf8.RuneCountInString(unit)+2 > max {
			out = append(out, cur)
			cur = unit
		} else if cur != "" {
			cur += "\n\n" + unit
		} else {
			cur = unit
		}
	}
	if strings.TrimSpace(cur) != "" {
		out = append(out, cur)
	}
	return out
}

// chunksOf returns the passages of markdown in a document of lang.
func chunksOf(markdown, lang string) []chunk {
	overview := overviewAnchor[lang]
	if overview == "" {
		overview = overviewAnchor["vi"]
	}
	markdown = strings.ReplaceAll(strings.ReplaceAll(markdown, "\r\n", "\n"), "\r", "\n")
	var out []chunk
	for _, sec := range splitSections(markdown, overview) {
		// A heading with nothing under it is no passage.
		if sec.headingOnly {
			continue
		}
		for i, text := range pieces(sec.text, maxChunkChars) {
			anchor := sec.anchor
			if i > 0 {
				anchor += "--" + strconv.Itoa(i+1)
			}
			out = append(out, chunk{anchor: anchor, heading: sec.heading, body: text})
		}
	}
	return out
}
