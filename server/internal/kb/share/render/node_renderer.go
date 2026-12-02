package render

import (
	"html"
	"strings"

	"github.com/yuin/goldmark/ast"
	east "github.com/yuin/goldmark/extension/ast"
	"github.com/yuin/goldmark/renderer"
	"github.com/yuin/goldmark/util"
)

// nodeRenderer replaces goldmark's renderers for every node that carries a
// URL or raw markup, so nothing reaches the page without passing the
// allow-list of urls.go.
type nodeRenderer struct {
	o      Options
	labels Labels
}

func newNodeRenderer(o Options) nodeRenderer {
	return nodeRenderer{o: o, labels: o.Labels.withDefaults()}
}

func skipNode(util.BufWriter, []byte, ast.Node, bool) (ast.WalkStatus, error) {
	return ast.WalkSkipChildren, nil
}

func (r nodeRenderer) RegisterFuncs(reg renderer.NodeRendererFuncRegisterer) {
	reg.Register(kindWikilink, r.wikilink)
	reg.Register(ast.KindLink, r.link)
	reg.Register(ast.KindAutoLink, r.autoLink)
	reg.Register(ast.KindImage, r.image)
	reg.Register(ast.KindFencedCodeBlock, r.fencedCode)
	reg.Register(ast.KindBlockquote, r.blockquote)
	reg.Register(ast.KindRawHTML, skipNode)
	reg.Register(ast.KindHTMLBlock, skipNode)
	reg.Register(east.KindTaskCheckBox, r.taskCheckBox)
}

// openAnchor writes <a …> for raw when the allow-list accepts it.
func openAnchor(w util.BufWriter, raw, class string) bool {
	u, external, ok := classifyURL(raw)
	if !ok {
		return false
	}
	_, _ = w.WriteString(`<a href="` + html.EscapeString(u) + `"`)
	if class != "" {
		_, _ = w.WriteString(` class="` + class + `"`)
	}
	if external {
		_, _ = w.WriteString(` rel="` + externalRel + `" target="_blank"`)
	}
	_ = w.WriteByte('>')
	return true
}

// linkDestination decodes entities and escapes the way a browser would, so
// the allow-list judges what the browser would follow.
func linkDestination(dest []byte) string {
	return string(util.UnescapePunctuations(util.ResolveEntityNames(util.ResolveNumericReferences(dest))))
}

// link keeps the children of a refused link inside a <span>.
func (r nodeRenderer) link(w util.BufWriter, _ []byte, node ast.Node, entering bool) (ast.WalkStatus, error) {
	raw := linkDestination(node.(*ast.Link).Destination)
	_, _, ok := classifyURL(raw)
	switch {
	case entering && ok:
		openAnchor(w, raw, "")
	case entering:
		_, _ = w.WriteString("<span>")
	case ok:
		_, _ = w.WriteString("</a>")
	default:
		_, _ = w.WriteString("</span>")
	}
	return ast.WalkContinue, nil
}

func (r nodeRenderer) autoLink(w util.BufWriter, src []byte, node ast.Node, entering bool) (ast.WalkStatus, error) {
	if !entering {
		return ast.WalkContinue, nil
	}
	a := node.(*ast.AutoLink)
	u := string(a.URL(src))
	if a.AutoLinkType == ast.AutoLinkEmail && !strings.HasPrefix(strings.ToLower(u), "mailto:") {
		u = "mailto:" + u
	}
	ok := openAnchor(w, u, "")
	_, _ = w.WriteString(html.EscapeString(string(a.Label(src))))
	if ok {
		_, _ = w.WriteString("</a>")
	}
	return ast.WalkContinue, nil
}

// image shows an image only through a resolved ticket URL; otherwise its alt
// text, so the page never loads an external image.
func (r nodeRenderer) image(w util.BufWriter, src []byte, node ast.Node, entering bool) (ast.WalkStatus, error) {
	if !entering {
		return ast.WalkContinue, nil
	}
	alt := html.EscapeString(plainText(node, src))
	if r.o.ResolveImage != nil {
		u, ok := r.o.ResolveImage(linkDestination(node.(*ast.Image).Destination))
		if ok && imageURLPattern.MatchString(u) {
			_, _ = w.WriteString(`<img src="` + u + `" alt="` + alt + `" loading="lazy">`)
			return ast.WalkSkipChildren, nil
		}
	}
	_, _ = w.WriteString(`<span class="img-missing">` + alt + `</span>`)
	return ast.WalkSkipChildren, nil
}

// wikilink links to a shared text, or writes its label without brackets when
// the target is missing, not shared, or resolved to anything but an internal
// href.
func (r nodeRenderer) wikilink(w util.BufWriter, _ []byte, node ast.Node, entering bool) (ast.WalkStatus, error) {
	if !entering {
		return ast.WalkContinue, nil
	}
	k := node.(*wikilink)
	label := k.Label
	if label == "" {
		label = k.Title
	}
	if r.o.ResolveWiki != nil {
		if href, ok := r.o.ResolveWiki(k.Title); ok {
			if _, external, valid := classifyURL(href); valid && !external && openAnchor(w, href, "wikilink") {
				_, _ = w.WriteString(html.EscapeString(label) + "</a>")
				return ast.WalkContinue, nil
			}
		}
	}
	_, _ = w.WriteString(html.EscapeString(label))
	return ast.WalkContinue, nil
}

func (r nodeRenderer) blockquote(w util.BufWriter, _ []byte, node ast.Node, entering bool) (ast.WalkStatus, error) {
	kind := ""
	if v, ok := node.AttributeString("data-callout"); ok {
		if b, ok := v.([]byte); ok {
			kind = string(b)
		}
	}
	switch {
	case kind == "tldr" && entering:
		_, _ = w.WriteString(`<div class="callout tldr" role="note" aria-label="TL;DR"><p class="tldr-label" aria-hidden="true">TL;DR</p>`)
	case kind != "" && entering:
		_, _ = w.WriteString(`<div class="callout" role="note">`)
	case kind != "":
		_, _ = w.WriteString("</div>\n")
	case entering:
		_, _ = w.WriteString("<blockquote>\n")
	default:
		_, _ = w.WriteString("</blockquote>\n")
	}
	return ast.WalkContinue, nil
}

// taskCheckBox draws a symbol instead of an <input>, which the sanitizer
// would drop anyway.
func (r nodeRenderer) taskCheckBox(w util.BufWriter, _ []byte, node ast.Node, entering bool) (ast.WalkStatus, error) {
	if !entering {
		return ast.WalkContinue, nil
	}
	class, label := "task", r.labels.TaskTodo
	if node.(*east.TaskCheckBox).IsChecked {
		class, label = "task task-done", r.labels.TaskDone
	}
	_, _ = w.WriteString(`<span class="` + class + `" role="img" aria-label="` + html.EscapeString(label) + `"></span> `)
	return ast.WalkContinue, nil
}
