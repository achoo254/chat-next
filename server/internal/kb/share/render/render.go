// Package render turns a Knowledge Base text into the HTML of its public
// share page: the reader, cut into the sections the KB reader shows, and a
// static slide deck.
//
// Every piece of Markdown passes four gates in order: a linear preflight
// scan that refuses shapes whose parse cost or output size explodes,
// goldmark with raw HTML off, an allow-list node renderer, and bluemonday as
// a second, independent layer. Each layer alone holds against the attack
// corpus in the tests. The output loads no external resource: images render
// only when the caller resolves them to a ticketed /i/ URL, and links reach
// only http(s), mailto, an in-page anchor or a shared text.
package render

import (
	"errors"
	"html/template"
	"strings"
)

// Version identifies the output of this package. It belongs in every cache
// key of rendered HTML; bump it whenever the HTML for a given text changes.
const Version = "1"

// ErrRefused reports a text the renderer will not turn into HTML: too large,
// a costly shape, or a tree too deep. The share page then shows the text as
// plain text with its download button, never an error page.
var ErrRefused = errors.New("render: text refused")

// maxOutput bounds the HTML of one text; the largest bomb that passes the
// preflight produced 8.3 MB.
const maxOutput = 16 << 20

// overviewID is the anchor of the part before the first heading, as in the
// KB reader.
const overviewID = "tong-quan"

// Options carries what the renderer needs from the caller. Both resolvers
// may be nil, which leaves every wikilink as its label and every image as
// its alt text.
type Options struct {
	// ResolveWiki maps the title of a [[Title]] or [[Title|label]] link to
	// the href of a shared text: /d/<uuid>, optionally with /present or a
	// #fragment. ok=false (target missing or not shared) renders the label
	// as plain text. Any other href is ignored the same way.
	ResolveWiki func(title string) (href string, ok bool)
	// ResolveImage maps an image destination to its ticketed URL,
	// /i/<ticket> with ticket in [A-Za-z0-9_-]. ok=false or any other URL
	// renders the alt text only, so no external image is ever loaded.
	ResolveImage func(src string) (url string, ok bool)
	// ReaderHref is the reader page of the text (/d/<uuid>), used by the
	// slides that send a wide table back to the reader. Empty leaves those
	// slides without a link.
	ReaderHref string
	// Labels are the fixed words of the output; empty fields take the
	// Vietnamese defaults of the KB reader.
	Labels Labels
}

// Labels are the words the renderer writes itself.
type Labels struct {
	Diagram   string // summary of a Mermaid block shown as source
	TaskDone  string // aria-label of a checked task
	TaskTodo  string // aria-label of an open task
	ReadTable string // link from a wide-table slide to the reader
	Previous  string // aria-label of the previous-slide link
	Next      string // aria-label of the next-slide link
}

func (l Labels) withDefaults() Labels {
	def := func(v, d string) string {
		if v == "" {
			return d
		}
		return v
	}
	return Labels{
		Diagram:   def(l.Diagram, "Sơ đồ (Mermaid)"),
		TaskDone:  def(l.TaskDone, "đã xong"),
		TaskTodo:  def(l.TaskTodo, "chưa xong"),
		ReadTable: def(l.ReadTable, "Xem bảng trong bài đọc"),
		Previous:  def(l.Previous, "Slide trước"),
		Next:      def(l.Next, "Slide sau"),
	}
}

// Section is one part of the reader: the text before the first H2/H3, then
// one per H2/H3. ID keeps the anchors of the KB reader; Title is empty for
// the overview. HTML is the sanitized body, without the heading, which the
// page writes itself (escaped) with id=ID.
type Section struct {
	ID    string
	Title string
	HTML  template.HTML
}

// Rendered is the reader of one text.
type Rendered struct {
	Sections []Section
}

// Document renders the reader of markdown section by section. A refused text
// returns an error wrapping ErrRefused.
func Document(markdown string, o Options) (Rendered, error) {
	markdown = normalizeNewlines(markdown)
	if err := preflight(markdown); err != nil {
		return Rendered{}, err
	}
	var out Rendered
	total := 0
	for _, s := range splitSections(markdown, overviewID) {
		h, err := renderFragment(s.Text, s.Anchor+"-", o)
		if err != nil {
			return Rendered{}, err
		}
		if total += len(h); total > maxOutput {
			return Rendered{}, refused("HTML too large")
		}
		// h passed the allow-list renderer and bluemonday.
		out.Sections = append(out.Sections, Section{ID: s.Anchor, Title: s.Heading, HTML: template.HTML(h)})
	}
	return out, nil
}

func normalizeNewlines(s string) string {
	if !strings.Contains(s, "\r") {
		return s
	}
	return strings.ReplaceAll(strings.ReplaceAll(s, "\r\n", "\n"), "\r", "\n")
}
