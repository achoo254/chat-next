package render

import (
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/text/unicode/norm"
)

// section is one part of a text as the KB reader splits it.
type section struct{ Anchor, Heading, Text string }

var (
	combiningMarks  = regexp.MustCompile("[̀-ͯ]")
	inlineMarkup    = regexp.MustCompile("[`*_\\[\\]()]")
	nonWord         = regexp.MustCompile(`[^a-z0-9]+`)
	fenceLine       = regexp.MustCompile("^\\s*(`{3,}|~{3,})")
	sectionHeading  = regexp.MustCompile(`^(#{1,3})\s+(.+?)\s*#*\s*$`)
	markdownEscaped = regexp.MustCompile("\\\\([\\\\`*_{}\\[\\]()#+\\-.!])")
)

// slugify builds an anchor the way the KB reader does: accents and inline
// markup dropped, đ folded to d, runs of other characters to "-", 80 bytes.
func slugify(s string) string {
	s = combiningMarks.ReplaceAllString(norm.NFD.String(s), "")
	s = strings.ToLower(strings.NewReplacer("đ", "d", "Đ", "d").Replace(s))
	s = strings.Trim(nonWord.ReplaceAllString(inlineMarkup.ReplaceAllString(s, ""), "-"), "-")
	if len(s) > 80 {
		s = s[:80]
	}
	return strings.TrimRight(s, "-")
}

// anchorSet hands out unique anchors, numbering repeats as the KB reader
// does (x, x-2, x-3, …).
type anchorSet struct {
	used  map[string]int
	taken map[string]bool
}

func newAnchorSet(reserved string) *anchorSet {
	return &anchorSet{used: map[string]int{reserved: 1}, taken: map[string]bool{reserved: true}}
}

func (a *anchorSet) unique(base string) string {
	seen := a.used[base]
	a.used[base] = seen + 1
	n, c := seen+1, base
	if seen > 0 {
		c = base + "-" + strconv.Itoa(n)
	}
	for a.taken[c] {
		n++
		c = base + "-" + strconv.Itoa(n)
	}
	a.taken[c] = true
	return c
}

// splitSections cuts md at every H2 and H3 outside fenced code; H1 lines
// are dropped, as the page shows the title itself. The part before the
// first heading takes the overview anchor and is skipped when empty.
func splitSections(md, overview string) []section {
	var out []section
	anchors := newAnchorSet(overview)
	cur := section{Anchor: overview}
	headed := false
	var lines []string
	flush := func() {
		t := strings.TrimSpace(strings.Join(lines, "\n"))
		if t == "" && !headed {
			return
		}
		if t == "" {
			t = cur.Heading
		}
		out = append(out, section{cur.Anchor, cur.Heading, t})
	}
	fence := ""
	for _, l := range strings.Split(md, "\n") {
		if m := fenceLine.FindStringSubmatch(l); m != nil {
			if fence == "" {
				fence = m[1]
			} else if m[1][0] == fence[0] && len(m[1]) >= len(fence) && strings.TrimSpace(l) == m[1] {
				fence = ""
			}
			lines = append(lines, l)
			continue
		}
		if fence == "" {
			if m := sectionHeading.FindStringSubmatch(l); m != nil {
				if len(m[1]) == 1 {
					continue
				}
				flush()
				title := markdownEscaped.ReplaceAllString(m[2], "$1")
				base := slugify(title)
				if base == "" {
					base = "muc"
				}
				cur, headed, lines = section{Anchor: anchors.unique(base), Heading: title}, true, nil
				continue
			}
		}
		lines = append(lines, l)
	}
	flush()
	return out
}
