package render

import (
	"regexp"
	"strings"
)

// slide is one slide of a deck, a port of kb-next present-slides.ts. The
// order of slide kinds must match it, so that #n points at the same slide
// as in the KB.
type slide struct {
	Kind   string
	Anchor string
	MD     string
	Items  []string
	Order  bool
	Start  int
	Term   string
	Lang   string
	Goto   []int
	Rows   [][][2]string
}

const (
	maxSlides  = 1000
	maxNesting = 20 // nested lists read as plain text below this
	codeLines  = 12 // lines of code per slide
	tableRows  = 3  // table rows per card slide
	tableCols  = 3  // wider tables send the reader back to the page
	listItems  = 3  // bullets per slide
	listChars  = 400
	statChars  = 120
)

var (
	tldrPrefix    = regexp.MustCompile(`(?i)^\[!TLDR\][ \t]*\n?`)
	warningPrefix = regexp.MustCompile(`(?i)^\[!WARNING\][ \t]*\n?`)
	stepItem      = regexp.MustCompile(`(?s)^\*\*(.+?)\*\*[:.]?\s*(.*)$`)
	statLine      = regexp.MustCompile(`(?s)^\*\*([+-]?(?:\d[\d.,]*\s?(?:%|x|×|k|K|M|B|GB|MB|ms|giờ|phút|ngày|năm|lần|tỷ|triệu|nghìn)|\d[\d.,]*\d))\*\*\s*(.+)$`)
)

func blockSlides(b block, anchor string, depth int) []slide {
	switch b.typ {
	case "paragraph":
		if jsLen(b.text) <= statChars {
			if m := statLine.FindStringSubmatch(b.text); m != nil {
				return []slide{{Kind: "stat", Anchor: anchor, Term: strings.TrimSpace(m[1]), MD: strings.TrimSpace(m[2])}}
			}
		}
		var out []slide
		for _, p := range pieces(b.text) {
			out = append(out, slide{Kind: "text", Anchor: anchor, MD: p})
		}
		return out
	case "heading":
		return []slide{{Kind: "text", Anchor: anchor, MD: "**" + b.text + "**"}}
	case "code":
		var out []slide
		lines := strings.Split(b.code, "\n")
		for i := 0; i < len(lines); i += codeLines {
			out = append(out, slide{Kind: "code", Anchor: anchor, Lang: b.lang, MD: strings.Join(lines[i:min(i+codeLines, len(lines))], "\n")})
		}
		return out
	case "quote":
		kind := "quote"
		if warningPrefix.MatchString(b.text) {
			kind = "warning"
		}
		return []slide{{Kind: kind, Anchor: anchor, MD: strings.TrimSpace(warningPrefix.ReplaceAllString(b.text, ""))}}
	case "image":
		return []slide{{Kind: "image", Anchor: anchor, MD: b.raw}}
	case "table":
		return tableSlides(b, anchor)
	}
	return listSlides(b, anchor, depth)
}

func tableSlides(b block, anchor string) []slide {
	if len(b.header) > tableCols {
		return []slide{{Kind: "table-link", Anchor: anchor}}
	}
	var out []slide
	for i := 0; i < len(b.rows); i += tableRows {
		var cards [][][2]string
		for _, r := range b.rows[i:min(i+tableRows, len(b.rows))] {
			var card [][2]string
			for k, h := range b.header {
				v := ""
				if k < len(r) {
					v = r[k]
				}
				card = append(card, [2]string{h, v})
			}
			cards = append(cards, card)
		}
		out = append(out, slide{Kind: "table-cards", Anchor: anchor, Rows: cards})
	}
	return out
}

func nested(md, anchor string, depth int) []slide {
	if blank(md) {
		return nil
	}
	if depth >= maxNesting {
		return []slide{{Kind: "text", Anchor: anchor, MD: md}}
	}
	var out []slide
	for _, b := range splitBlocks(md) {
		out = append(out, blockSlides(b, anchor, depth+1)...)
	}
	return out
}

// stepSlides turns an ordered list of 2 to 6 bold-led items into step
// slides, or returns false.
func stepSlides(b block, anchor string, depth int) ([]slide, bool) {
	if !b.ordered || len(b.items) < 2 || len(b.items) > 6 {
		return nil, false
	}
	var steps [][3]string
	for _, it := range b.items {
		first, rest, _ := strings.Cut(it, "\n")
		m := stepItem.FindStringSubmatch(strings.TrimSpace(first))
		if m == nil {
			return nil, false
		}
		steps = append(steps, [3]string{strings.TrimSpace(m[1]), strings.TrimSpace(m[2]), rest})
	}
	var out []slide
	for i, m := range steps {
		ps := []string{""}
		if m[1] != "" {
			ps = pieces(m[1])
		}
		out = append(out, slide{Kind: "step", Anchor: anchor, Term: m[0], MD: ps[0], Start: i + 1})
		for _, p := range ps[1:] {
			out = append(out, slide{Kind: "text", Anchor: anchor, MD: p})
		}
		out = append(out, nested(m[2], anchor, depth)...)
	}
	return out, true
}

func listSlides(b block, anchor string, depth int) []slide {
	if out, ok := stepSlides(b, anchor, depth); ok {
		return out
	}
	type item struct {
		text string
		n    int
	}
	var out []slide
	var pending []item
	flush := func() {
		var group []item
		size := 0
		emit := func() {
			if len(group) > 0 {
				s := slide{Kind: "bullets", Anchor: anchor, Order: b.ordered, Start: group[0].n}
				for _, x := range group {
					s.Items = append(s.Items, x.text)
				}
				out = append(out, s)
			}
			group, size = nil, 0
		}
		for _, x := range pending {
			if len(group) == listItems || (len(group) > 0 && size+jsLen(x.text) > listChars) {
				emit()
			}
			group = append(group, x)
			size += jsLen(x.text)
		}
		emit()
		pending = nil
	}
	for i, x := range b.items {
		first, rest, _ := strings.Cut(x, "\n")
		first = strings.TrimSpace(first)
		if jsLen(first) > pieceLen {
			flush()
			for _, p := range pieces(first) {
				out = append(out, slide{Kind: "bullets", Anchor: anchor, Items: []string{p}, Order: b.ordered, Start: b.start + i})
			}
		} else if first != "" {
			pending = append(pending, item{first, b.start + i})
		}
		if !blank(rest) {
			flush()
			out = append(out, nested(rest, anchor, depth)...)
		}
	}
	flush()
	return out
}
