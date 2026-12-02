package render

import (
	"fmt"
	"strings"
)

// Bounds of the preflight scan. goldmark cannot be stopped half way, so
// shapes whose parse cost is quadratic, or whose output is far larger than
// the input, are refused before it sees them. No real KB text came near any
// of these; the bomb samples that hung the parser for seconds all trip one.
const (
	maxBytes       = 1 << 20 // the KB stores at most 1 MB per text
	maxOpeners     = 1000    // "[" in one run of lines without a blank line
	maxMarkers     = 60      // container markers opening one line (> - 1.)
	maxIndent      = 400     // columns of leading space
	maxTableCells  = 50_000  // columns of a delimiter row times the lines under it, whole text
	maxFootnoteRef = 2_000   // "[^" in the whole text
)

// refused wraps ErrRefused with the reason, for logs; callers test with
// errors.Is.
func refused(reason string) error { return fmt.Errorf("%w: %s", ErrRefused, reason) }

// preflight is one linear pass over src that refuses costly shapes.
func preflight(src string) error {
	if len(src) > maxBytes {
		return refused("text larger than 1 MB")
	}
	if strings.Count(src, "[^") > maxFootnoteRef {
		return refused("too many footnote references")
	}
	openers, cells, cols := 0, 0, 0
	for len(src) > 0 {
		line := src
		if i := strings.IndexByte(src, '\n'); i >= 0 {
			line, src = src[:i], src[i+1:]
		} else {
			src = ""
		}
		markers, indent := lineOpening(line)
		rest := strings.Trim(line, " \t\r")
		if strings.Trim(rest, "-*_ ") == "" && !strings.Contains(rest, "- ") && !strings.Contains(rest, "* ") {
			markers = 0 // a thematic break, not nested lists
		}
		if markers > maxMarkers {
			return refused("too many nested containers on one line")
		}
		if indent > maxIndent {
			return refused("indent too deep")
		}
		if strings.Trim(rest, "> \t") == "" {
			openers, cols = 0, 0
			continue
		}
		openers += strings.Count(line, "[")
		if openers > maxOpeners {
			return refused("too many brackets in one paragraph")
		}
		if cols > 0 {
			cells += cols
		}
		if d := strings.TrimLeft(rest, "> \t"); strings.Contains(d, "-") && strings.Trim(d, "|:- \t") == "" {
			cols = max(cols, strings.Count(d, "|")+1)
			cells += cols
		}
		if cells > maxTableCells {
			return refused("table too large")
		}
	}
	return nil
}

// lineOpening counts the container markers and the columns of space that
// open line, stopping at its first other character.
func lineOpening(line string) (markers, indent int) {
	for i := 0; i < len(line); i++ {
		switch c := line[i]; {
		case c == ' ':
			indent++
		case c == '\t':
			indent += 4
		case c == '>' || c == '-' || c == '*' || c == '+' || c == '.' || c == ')':
			markers++
		case c >= '0' && c <= '9':
		default:
			return markers, indent
		}
	}
	return markers, indent
}
