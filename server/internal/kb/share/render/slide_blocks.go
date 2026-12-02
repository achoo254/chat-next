package render

import (
	"regexp"
	"strconv"
	"strings"
)

// block is one top-level Markdown block, as kb-next present-slides.ts reads
// it with line patterns (not the full parser).
type block struct {
	typ, text, raw, lang, code string
	items                      []string
	ordered                    bool
	start                      int
	header                     []string
	rows                       [][]string
}

var (
	blockFence   = regexp.MustCompile("^\\s*(```+|~~~+)\\s*([\\w+-]*)")
	blockItem    = regexp.MustCompile(`^(\s*)([-*+]|\d+[.)])\s+(.*)$`)
	blockRow     = regexp.MustCompile(`^\s*\|.*\|\s*$`)
	blockSep     = regexp.MustCompile(`^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$`)
	blockImage   = regexp.MustCompile(`^!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)$`)
	blockHeading = regexp.MustCompile(`^#{1,6}\s+(.*)$`)
)

func blank(s string) bool { return strings.TrimSpace(s) == "" }
func lead(s string) int   { return len(s) - len(strings.TrimLeft(s, " \t")) }

func tableCells(l string) []string {
	l = strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(l), "|"), "|")
	out := strings.Split(l, "|")
	for i := range out {
		out[i] = strings.TrimSpace(out[i])
	}
	return out
}

// topItem matches a list item that starts at column 0.
func topItem(l string) []string {
	if m := blockItem.FindStringSubmatch(l); m != nil && m[1] == "" {
		return m
	}
	return nil
}

func quoted(l string) bool { return strings.HasPrefix(strings.TrimLeft(l, " \t"), ">") }

func splitBlocks(md string) []block {
	lines := strings.Split(normalizeNewlines(md), "\n")
	var out []block
	for i := 0; i < len(lines); {
		l := lines[i]
		switch {
		case blank(l):
			i++
		case blockFence.MatchString(l):
			m := blockFence.FindStringSubmatch(l)
			j := i + 1
			for j < len(lines) && !strings.HasPrefix(strings.TrimSpace(lines[j]), m[1]) {
				j++
			}
			end := min(j+1, len(lines))
			out = append(out, block{typ: "code", lang: m[2], code: strings.Join(lines[i+1:j], "\n"), raw: strings.Join(lines[i:end], "\n")})
			i = j + 1
		case blockHeading.MatchString(l):
			out = append(out, block{typ: "heading", text: strings.TrimSpace(blockHeading.FindStringSubmatch(l)[1]), raw: l})
			i++
		case blockRow.MatchString(l) && i+1 < len(lines) && blockSep.MatchString(lines[i+1]):
			j := i + 2
			var rows [][]string
			for j < len(lines) && blockRow.MatchString(lines[j]) {
				rows = append(rows, tableCells(lines[j]))
				j++
			}
			out = append(out, block{typ: "table", header: tableCells(l), rows: rows})
			i = j
		case quoted(l):
			j := i
			var q []string
			for j < len(lines) && quoted(lines[j]) {
				s := strings.TrimLeft(lines[j], " \t")[1:]
				if s != "" && (s[0] == ' ' || s[0] == '\t') {
					s = s[1:]
				}
				q = append(q, s)
				j++
			}
			out = append(out, block{typ: "quote", text: strings.TrimSpace(strings.Join(q, "\n")), raw: strings.Join(lines[i:j], "\n")})
			i = j
		case topItem(l) != nil:
			var b block
			b, i = readList(lines, i)
			out = append(out, b)
		default:
			j := i + 1
			for j < len(lines) && !blank(lines[j]) {
				n := lines[j]
				if blockFence.MatchString(n) || blockHeading.MatchString(n) || quoted(n) || blockRow.MatchString(n) || topItem(n) != nil {
					break
				}
				j++
			}
			t := strings.TrimSpace(strings.Join(lines[i:j], "\n"))
			if m := blockImage.FindStringSubmatch(t); m != nil {
				out = append(out, block{typ: "image", text: m[1], raw: t})
			} else {
				out = append(out, block{typ: "paragraph", text: t})
			}
			i = j
		}
	}
	return out
}

// readList reads the list starting at lines[i]; each item keeps its
// continuation lines, de-indented. Items are gathered as line slices and
// joined once, so a huge item costs linear time.
func readList(lines []string, i int) (block, int) {
	m := topItem(lines[i])
	b := block{typ: "list", start: 1}
	if m[2][0] >= '0' && m[2][0] <= '9' {
		b.ordered = true
		if n, err := strconv.Atoi(strings.TrimRight(m[2], ".)")); err == nil {
			b.start = n
		}
	}
	var items [][]string
	indent, j := 2, i
	for ; j < len(lines); j++ {
		c := lines[j]
		if it := topItem(c); it != nil {
			items = append(items, []string{it[3]})
			indent = len(it[2]) + 1
			continue
		}
		if !blank(c) && lead(c) > 0 && len(items) > 0 {
			items[len(items)-1] = append(items[len(items)-1], c[min(lead(c), indent):])
			continue
		}
		if !blank(c) {
			break
		}
		next := ""
		if j+1 < len(lines) {
			next = lines[j+1]
		}
		cont := !blank(next) && lead(next) > 0
		if topItem(next) == nil && !cont {
			break
		}
		if cont && len(items) > 0 {
			items[len(items)-1] = append(items[len(items)-1], "")
		}
	}
	for _, it := range items {
		b.items = append(b.items, strings.Join(it, "\n"))
	}
	return b, j
}
