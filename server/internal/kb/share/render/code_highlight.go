package render

import (
	"bytes"
	"html"
	"regexp"
	"strings"

	"github.com/alecthomas/chroma/v2"
	chtml "github.com/alecthomas/chroma/v2/formatters/html"
	"github.com/alecthomas/chroma/v2/lexers"
	"github.com/alecthomas/chroma/v2/styles"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/util"
)

// maxHighlight is the longest code block given colours; longer ones stay
// plain, since the lexers backtrack.
const maxHighlight = 64 << 10

var (
	// Classes, never inline styles: the page's CSP forbids them and CodeCSS
	// carries the colours.
	codeFormatter = chtml.New(chtml.WithClasses(true), chtml.PreventSurroundingPre(true))
	codeStyle     = styles.Get("github")
	// languageName is what a fence's info string may name; anything else is
	// shown without colours.
	languageName = regexp.MustCompile(`^[A-Za-z0-9+#-]{1,24}$`)
)

// CodeCSS is the stylesheet of the highlighted code classes.
func CodeCSS() (string, error) {
	var b strings.Builder
	if err := codeFormatter.WriteCSS(&b, codeStyle); err != nil {
		return "", err
	}
	return b.String(), nil
}

func writePlainCode(w util.BufWriter, code string) {
	_, _ = w.WriteString(`<pre tabindex="0"><code>` + html.EscapeString(code) + "</code></pre>\n")
}

func writeHighlighted(w util.BufWriter, lang, code string) {
	if lang == "" || len(code) > maxHighlight || !languageName.MatchString(lang) {
		writePlainCode(w, code)
		return
	}
	lx := lexers.Get(lang)
	if lx == nil {
		writePlainCode(w, code)
		return
	}
	it, err := chroma.Coalesce(lx).Tokenise(nil, code)
	if err != nil {
		writePlainCode(w, code)
		return
	}
	var b bytes.Buffer
	if err := codeFormatter.Format(&b, codeStyle, it); err != nil {
		writePlainCode(w, code)
		return
	}
	_, _ = w.WriteString(`<pre tabindex="0" class="chroma"><code>` + b.String() + "</code></pre>\n")
}

// fencedCode highlights a fenced block; a Mermaid block shows its source in
// a <details>, since drawing it would need a server-side renderer.
func (r nodeRenderer) fencedCode(w util.BufWriter, src []byte, node ast.Node, entering bool) (ast.WalkStatus, error) {
	if !entering {
		return ast.WalkSkipChildren, nil
	}
	c := node.(*ast.FencedCodeBlock)
	var b strings.Builder
	for i := 0; i < c.Lines().Len(); i++ {
		s := c.Lines().At(i)
		b.Write(s.Value(src))
	}
	lang := string(c.Language(src))
	if strings.EqualFold(lang, "mermaid") {
		_, _ = w.WriteString(`<details class="diagram"><summary>` + html.EscapeString(r.labels.Diagram) + `</summary>`)
		writePlainCode(w, b.String())
		_, _ = w.WriteString("</details>\n")
		return ast.WalkSkipChildren, nil
	}
	writeHighlighted(w, lang, b.String())
	return ast.WalkSkipChildren, nil
}
