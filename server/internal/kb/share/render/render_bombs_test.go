package render

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

// within runs f and reports whether it finished before limit. A goroutine
// that overruns cannot be stopped, so the test fails at once.
func within(limit time.Duration, f func()) (time.Duration, bool) {
	done := make(chan struct{})
	start := time.Now()
	go func() { f(); close(done) }()
	select {
	case <-done:
		return time.Since(start), true
	case <-time.After(limit):
		return limit, false
	}
}

func repeatUntil(n int, f func(b *strings.Builder, i int)) string {
	var b strings.Builder
	for i := 0; b.Len() < n; i++ {
		f(&b, i)
	}
	return b.String()
}

// refusedBombs are the shapes that kept goldmark busy for seconds, or blew
// its output up, before the preflight existed.
func refusedBombs(n int) map[string]string {
	r := strings.Repeat
	return map[string]string{
		"nested-quote": r(">", n) + "a",
		"nested-list":  r("- ", n/2) + "a",
		"link-open":    r("[a](", n/4),
		"table-500":    "|" + r("a|", 500) + "\n|" + r("-|", 500) + "\n" + r("|a|\n", n/40),
		"brackets":     r("[", n),
		"wiki-open":    r("[[a", n/3),
		"olist":        r("1. ", n/3) + "a",
		"footnotes":    r("[^a]", n/4),
	}
}

// costlyBombs pass the preflight; each must still render, or be refused,
// quickly.
func costlyBombs(n int) map[string]string {
	r := strings.Repeat
	hl := min(n, maxHighlight-1)
	return map[string]string{
		"brackets-pair": r("[", 900) + "a" + r("]", n/2), "img-nest": r("![", 250) + "a" + r("](x)", n/4),
		"emph": r("*a ", n/3), "emph-nest": r("*a **a ", n/7), "emph-close": r("*", n/2) + "a" + r("*", n/2), "emph-mix": r("a**b", n/4) + r("c* ", n/6),
		"ticks":    repeatUntil(n, func(b *strings.Builder, i int) { b.WriteString(r("`", i%1400+1) + " ") }),
		"entities": r("&#x41;", n/6), "lt": r("<", n), "lt-a": r("<a ", n/3), "comment": r("<!--", n/4), "autolink": r("http://a.b ", n/11),
		"www": r("www.", n/4), "at": r("a@", n/2), "tilde": r("~~a ", n/4), "newlines": r("\n", n), "tabs": r("\t", n/8), "backslash": r("\\", n), "long-line": r("a", n),
		"refs":        repeatUntil(n, func(b *strings.Builder, i int) { fmt.Fprintf(b, "[r%d]: /d/x%d\n\n[r%d] ", i, i, i/2) }),
		"indent-list": repeatUntil(n, func(b *strings.Builder, i int) { b.WriteString(r("  ", i%150) + "- a\n") }),
		"fences":      r("```\na\n```\n", n/10),
		"sentences":   r("`a. ", n/4), "list-item": "- " + r("a\n  b\n\n", n/7),
		"hl-bash": "```bash\n" + r("$(", hl/2) + "\n```", "hl-xml": "```xml\n" + r("<a ", hl/3) + "\n```", "hl-json": "```json\n" + r("{\"a\":", hl/5) + "\n```",
		"hl-go": "```go\n" + r("/*", hl/2) + "\n```", "hl-sql": "```sql\n" + r("'", hl-1) + "\n```",
		"hl-many": r("```bash\n"+r("$(", 2000)+"\n```\n", n/4012),
	}
}

const bombSize = 200 << 10

func TestBombsRefusedFast(t *testing.T) {
	for name, src := range refusedBombs(bombSize) {
		var err1, err2 error
		el, ok := within(time.Second, func() {
			_, err1 = Document(src, Options{})
			_, err2 = Slides("t", src, Options{})
		})
		if !ok {
			t.Fatalf("%s: not refused within 1s", name)
		}
		if !errors.Is(err1, ErrRefused) || !errors.Is(err2, ErrRefused) {
			t.Errorf("%s: errors %v, %v; want ErrRefused", name, err1, err2)
		}
		t.Logf("%-13s in=%7d t=%v", name, len(src), el.Round(time.Microsecond))
	}
}

func TestBombsBounded(t *testing.T) {
	// The slowest sample takes about 0.2 s; -race on shared CI runners is
	// about ten times slower and only has to finish.
	limit := 3 * time.Second
	if raceDetector {
		limit = 2 * time.Minute
	}
	for name, src := range costlyBombs(bombSize) {
		var size int
		var err error
		el, ok := within(limit, func() {
			doc, derr := Document(src, Options{})
			for _, s := range doc.Sections {
				size += len(s.HTML)
			}
			deck, serr := Slides("t", src, Options{})
			size += len(deck)
			err = errors.Join(derr, serr)
		})
		if !ok {
			t.Fatalf("%s: still rendering after %v", name, limit)
		}
		if err != nil && !errors.Is(err, ErrRefused) {
			t.Errorf("%s: %v", name, err)
		}
		t.Logf("%-13s in=%7d t=%8v out=%d refused=%v", name, len(src), el.Round(time.Millisecond), size, err != nil)
	}
}
