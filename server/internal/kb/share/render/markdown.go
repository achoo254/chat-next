package render

import (
	"bytes"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/parser"
	"github.com/yuin/goldmark/renderer"
	ghtml "github.com/yuin/goldmark/renderer/html"
	"github.com/yuin/goldmark/text"
	"github.com/yuin/goldmark/util"
)

// maxDepth bounds the parsed tree; the deepest real text is far below, and
// the renderer walks the tree recursively.
const maxDepth = 100

// tooDeepKey marks, in the parser context, a tree the transformer refused.
var tooDeepKey = parser.NewContextKey()

// newMarkdown builds a goldmark with raw HTML off (no WithUnsafe: raw HTML
// is also dropped by the node renderer) and footnote ids prefixed with
// idPrefix, so the footnotes of two sections never share an id.
func newMarkdown(idPrefix string, o Options) goldmark.Markdown {
	return goldmark.New(
		goldmark.WithExtensions(
			extension.NewTable(extension.WithTableCellAlignMethod(extension.TableCellAlignAttribute)),
			extension.Strikethrough, extension.Linkify, extension.TaskList,
			extension.NewFootnote(extension.WithFootnoteIDPrefix(idPrefix))),
		goldmark.WithParserOptions(
			parser.WithInlineParsers(util.Prioritized(wikiParser{}, 150)),
			parser.WithASTTransformers(util.Prioritized(shapeTransformer{}, 500))),
		goldmark.WithRendererOptions(
			ghtml.WithXHTML(),
			renderer.WithNodeRenderers(util.Prioritized(newNodeRenderer(o), 100))),
	)
}

// toHTML runs the preflight, the parser and the allow-list renderer, without
// the sanitizer. The tests use it to prove the renderer holds on its own.
func toHTML(src, idPrefix string, o Options) ([]byte, error) {
	if err := preflight(src); err != nil {
		return nil, err
	}
	md := newMarkdown(idPrefix, o)
	b := []byte(src)
	pc := parser.NewContext()
	doc := md.Parser().Parse(text.NewReader(b), parser.WithContext(pc))
	if pc.Get(tooDeepKey) != nil {
		return nil, refused("tree too deep")
	}
	var out bytes.Buffer
	if err := md.Renderer().Render(&out, b, doc); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// renderFragment renders one piece of Markdown through every gate.
func renderFragment(src, idPrefix string, o Options) (string, error) {
	raw, err := toHTML(src, idPrefix, o)
	if err != nil {
		return "", err
	}
	return sanitize(raw), nil
}
