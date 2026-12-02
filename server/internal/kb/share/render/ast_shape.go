package render

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/parser"
	"github.com/yuin/goldmark/text"
)

// wikilink is a [[Title]] or [[Title|label]] link between KB texts.
type wikilink struct {
	ast.BaseInline
	Title, Label string
}

var kindWikilink = ast.NewNodeKind("Wikilink")

func (n *wikilink) Kind() ast.NodeKind            { return kindWikilink }
func (n *wikilink) Dump(source []byte, level int) { ast.DumpHelper(n, source, level, nil, nil) }

// wikiParser reads wikilinks; the pattern matches the KB's own.
type wikiParser struct{}

var wikiPattern = regexp.MustCompile(`^\[\[([^\]\n|]+)(?:\|([^\]\n]*))?\]\]`)

func (wikiParser) Trigger() []byte { return []byte{'['} }

func (wikiParser) Parse(_ ast.Node, block text.Reader, _ parser.Context) ast.Node {
	line, _ := block.PeekLine()
	if len(line) < 5 || line[1] != '[' {
		return nil
	}
	if len(line) > 1024 {
		line = line[:1024]
	}
	m := wikiPattern.FindSubmatch(line)
	if m == nil {
		return nil
	}
	block.Advance(len(m[0]))
	return &wikilink{Title: strings.TrimSpace(string(m[1])), Label: strings.TrimSpace(string(m[2]))}
}

// shapeTransformer refuses trees deeper than maxDepth, then marks the KB's
// callouts (> [!TLDR], > [!WARNING]) and step cards (an ordered list of 2 to
// 6 items, each opening with bold text), with the rules of the KB reader.
type shapeTransformer struct{}

var (
	warningMarker = regexp.MustCompile(`^\[!WARNING\][ \t]*$`)
	tldrMarker    = regexp.MustCompile(`(?i)^\[!TLDR\][ \t]*$`)
	stepNumber    = regexp.MustCompile(`^(\d{1,3})[.:)]?$`)
)

func (shapeTransformer) Transform(doc *ast.Document, r text.Reader, pc parser.Context) {
	if !depthWithin(doc, maxDepth) {
		pc.Set(tooDeepKey, true)
		return
	}
	src := r.Source()
	_ = ast.Walk(doc, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			return ast.WalkContinue, nil
		}
		switch t := n.(type) {
		case *ast.Blockquote:
			markCallout(t, src)
		case *ast.List:
			markSteps(t, src)
		}
		return ast.WalkContinue, nil
	})
}

// depthWithin walks without recursion: it runs before anything may recurse.
func depthWithin(root ast.Node, limit int) bool {
	n, d := root, 0
	for n != nil {
		if d > limit {
			return false
		}
		if c := n.FirstChild(); c != nil {
			n, d = c, d+1
			continue
		}
		for n != nil && n != root && n.NextSibling() == nil {
			n, d = n.Parent(), d-1
		}
		if n == nil || n == root {
			return true
		}
		n = n.NextSibling()
	}
	return true
}

func markCallout(q *ast.Blockquote, src []byte) {
	p, ok := q.FirstChild().(*ast.Paragraph)
	if !ok || p.Lines().Len() == 0 {
		return
	}
	first := p.Lines().At(0)
	line := strings.TrimRight(string(first.Value(src)), "\r\n")
	var kind string
	switch {
	case warningMarker.MatchString(line):
		kind = "warning"
	case tldrMarker.MatchString(line):
		kind = "tldr"
	default:
		return
	}
	q.SetAttributeString("data-callout", []byte(kind))
	// Drop the inline nodes that came from the marker line.
	for c := p.FirstChild(); c != nil; {
		next := c.NextSibling()
		tx, ok := c.(*ast.Text)
		if !ok || tx.Segment.Start >= first.Stop {
			break
		}
		p.RemoveChild(p, c)
		c = next
	}
	if p.ChildCount() == 0 {
		q.RemoveChild(q, p)
	}
}

func markSteps(l *ast.List, src []byte) {
	if !l.IsOrdered() || l.ChildCount() < 2 || l.ChildCount() > 6 {
		return
	}
	for li := l.FirstChild(); li != nil; li = li.NextSibling() {
		if stepTerm(li, src) == "" {
			return
		}
	}
	l.SetAttributeString("class", []byte("steps"))
	for li := l.FirstChild(); li != nil; li = li.NextSibling() {
		// Attribute values are escaped by the renderer when written.
		li.SetAttributeString("data-mark", []byte(stepMark(stepTerm(li, src))))
	}
}

// stepTerm is the bold text opening a list item, or "".
func stepTerm(li ast.Node, src []byte) string {
	p := li.FirstChild()
	if p == nil {
		return ""
	}
	e, ok := p.FirstChild().(*ast.Emphasis)
	if !ok || e.Level != 2 {
		return ""
	}
	return strings.TrimSpace(plainText(e, src))
}

// stepMark is the number in the first two words of the term, or its first
// letter in upper case.
func stepMark(term string) string {
	for i, w := range strings.Fields(term) {
		if i > 1 {
			break
		}
		if m := stepNumber.FindStringSubmatch(w); m != nil {
			return m[1]
		}
	}
	r, _ := utf8.DecodeRuneInString(term)
	if r == utf8.RuneError {
		return "·"
	}
	return string(unicode.ToUpper(r))
}

// plainText is the text under n, without markup.
func plainText(n ast.Node, src []byte) string {
	var b strings.Builder
	_ = ast.Walk(n, func(c ast.Node, entering bool) (ast.WalkStatus, error) {
		if entering {
			switch t := c.(type) {
			case *ast.Text:
				b.Write(t.Segment.Value(src))
			case *ast.String:
				b.Write(t.Value)
			}
		}
		return ast.WalkContinue, nil
	})
	return b.String()
}
