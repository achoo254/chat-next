package render

import (
	"regexp"
	"strings"
	"unicode/utf16"

	"github.com/rivo/uniseg"
)

// Text slides are cut to the lengths of kb-next present-slides.ts, measured
// as JavaScript does, in UTF-16 units.
const (
	pieceLen    = 200 // a text slide
	fitLen      = 260 // one sentence kept whole
	maxJoinByte = 4096
)

var (
	newlineRun = regexp.MustCompile(`\s*\n\s*`)
	clauseCut  = regexp.MustCompile(`(?:[,;:]|\s—)\s+`)
	wordCut    = regexp.MustCompile(`\s+`)
)

func jsLen(s string) int { return len(utf16.Encode([]rune(s))) }

// balanced reports whether s closes every code span, bold and bracket it
// opens, so a cut never splits one.
func balanced(s string) bool {
	return strings.Count(s, "`")%2 == 0 && strings.Count(s, "**")%2 == 0 && strings.Count(s, "[") == strings.Count(s, "]")
}

// joinBalanced glues consecutive parts until the markup balances. A run that
// never balances is cut once it passes maxJoinByte, which the KB does not
// do; it keeps hostile text linear, and pieces cuts such a run further
// anyway.
func joinBalanced(parts []string) []string {
	var out []string
	var p strings.Builder
	for _, x := range parts {
		p.WriteString(x)
		if p.Len() > maxJoinByte || balanced(p.String()) {
			if t := strings.TrimSpace(p.String()); t != "" {
				out = append(out, t)
			}
			p.Reset()
		}
	}
	if t := strings.TrimSpace(p.String()); t != "" {
		out = append(out, t)
	}
	return out
}

func sentences(s string) []string {
	rest, state := strings.TrimSpace(newlineRun.ReplaceAllString(s, " ")), -1
	var parts []string
	for rest != "" {
		var x string
		x, rest, state = uniseg.FirstSentenceInString(rest, state)
		parts = append(parts, x)
	}
	return joinBalanced(parts)
}

// cutAfter splits after each separator, dropping the separator's trailing
// spaces as a JavaScript split does.
func cutAfter(s string, re *regexp.Regexp) []string {
	var parts []string
	last := 0
	for _, m := range re.FindAllStringIndex(s, -1) {
		parts = append(parts, strings.TrimRight(s[last:m[1]], " \t\n"))
		last = m[1]
	}
	return joinBalanced(append(parts, s[last:]))
}

// gather joins parts with spaces into runs of at most pieceLen.
func gather(parts []string) []string {
	var out []string
	cur := ""
	for _, p := range parts {
		switch {
		case cur != "" && jsLen(cur)+1+jsLen(p) > pieceLen:
			out = append(out, cur)
			cur = p
		case cur != "":
			cur += " " + p
		default:
			cur = p
		}
	}
	if cur != "" {
		out = append(out, cur)
	}
	return out
}

// fit cuts an over-long sentence at clauses, then at words.
func fit(s string) []string {
	if jsLen(s) <= fitLen {
		return []string{s}
	}
	var out []string
	for _, p := range gather(cutAfter(s, clauseCut)) {
		if jsLen(p) <= fitLen {
			out = append(out, p)
		} else {
			out = append(out, gather(cutAfter(p, wordCut))...)
		}
	}
	return out
}

// pieces cuts a paragraph into text slides of whole sentences.
func pieces(s string) []string {
	if jsLen(s) <= pieceLen {
		return []string{s}
	}
	var out []string
	cur := ""
	for _, x := range sentences(s) {
		switch {
		case jsLen(x) > pieceLen:
			if cur != "" {
				out = append(out, cur)
			}
			cur = ""
			out = append(out, fit(x)...)
		case cur != "" && jsLen(cur)+1+jsLen(x) > pieceLen:
			out = append(out, cur)
			cur = x
		case cur != "":
			cur += " " + x
		default:
			cur = x
		}
	}
	if cur != "" {
		out = append(out, cur)
	}
	return out
}
