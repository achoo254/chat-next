package render

import (
	"html/template"
	"strconv"
	"strings"
)

// DeckCSS is the layout every deck needs: one slide per screen, snapped,
// so #n links and Back move between slides without script. The deck page
// sets class="deck" on <body>; colours and type come from the page's own
// stylesheet.
const DeckCSS = `html:has(body.deck){scroll-snap-type:y mandatory}
.slide{min-height:100vh;min-height:100dvh;scroll-snap-align:start;box-sizing:border-box;display:flex;flex-direction:column;justify-content:center;overflow-wrap:anywhere}
.slide-in{flex:1;display:flex;flex-direction:column;justify-content:center;max-width:48rem;width:100%;margin:0 auto}
.slide-nav{display:flex;gap:1rem;justify-content:center;align-items:center}
`

// slideTemplate writes the frame and the fixed text of every slide; only
// Body and Items hold HTML, which came out of renderFragment.
var slideTemplate = template.Must(template.New("deck").Parse(
	`{{range .Slides}}<section class="slide" id="{{.N}}"><div class="slide-in k-{{.Kind}}">` +
		`{{if or (eq .Kind "cover") (eq .Kind "section") (eq .Kind "end")}}<h2>{{.Term}}</h2>` +
		`{{else if eq .Kind "toc"}}<ol>{{range .TOC}}<li><a href="#{{.Goto}}">{{.Title}}</a></li>{{end}}</ol>` +
		`{{else if or (eq .Kind "tldr") (eq .Kind "bullets")}}` +
		`{{if .Ordered}}<ol start="{{.Start}}">{{range .Items}}<li>{{.}}</li>{{end}}</ol>` +
		`{{else}}<ul>{{range .Items}}<li>{{.}}</li>{{end}}</ul>{{end}}` +
		`{{else if or (eq .Kind "step") (eq .Kind "stat")}}<h2>{{.Term}}</h2>{{.Body}}` +
		`{{else if eq .Kind "table-cards"}}{{range .Cards}}<dl>{{range .}}<dt>{{.Term}}</dt><dd>{{.Desc}}</dd>{{end}}</dl>{{end}}` +
		`{{else if eq .Kind "table-link"}}<p>{{if .Href}}<a href="{{.Href}}">{{$.Labels.ReadTable}}</a>{{else}}{{$.Labels.ReadTable}}{{end}}</p>` +
		`{{else}}{{.Body}}{{end}}` +
		`</div><nav class="slide-nav">` +
		`{{if .Prev}}<a href="#{{.Prev}}" aria-label="{{$.Labels.Previous}}">←</a>{{end}}` +
		`<span>{{.N}} / {{$.Total}}</span>` +
		`{{if .Next}}<a href="#{{.Next}}" aria-label="{{$.Labels.Next}}">→</a>{{end}}` +
		"</nav></section>\n{{end}}"))

type deckView struct {
	Slides []slideView
	Total  int
	Labels Labels
}

type slideView struct {
	N, Prev, Next int // 1-based; 0 = none
	Kind, Term    string
	Body          template.HTML
	Items         []template.HTML
	Ordered       bool
	Start         int
	TOC           []tocEntry
	Cards         [][]cardCell
	Href          string
}

type tocEntry struct {
	Goto  int
	Title string
}

type cardCell struct{ Term, Desc template.HTML }

// Slides renders the static deck of a text: each slide a
// <section id="n"> with links to its neighbours. title goes on the cover
// and end slides. A refused text returns an error wrapping ErrRefused.
func Slides(title, markdown string, o Options) (template.HTML, error) {
	markdown = normalizeNewlines(markdown)
	if err := preflight(markdown); err != nil {
		return "", err
	}
	ss := buildSlides(title, splitSections(markdown, overviewID))
	view := deckView{Total: len(ss), Labels: o.Labels.withDefaults()}
	size := 0
	for i, s := range ss {
		v, err := viewSlide(s, i+1, o)
		if err != nil {
			return "", err
		}
		if i > 0 {
			v.Prev = i
		}
		if i < len(ss)-1 {
			v.Next = i + 2
		}
		if size += v.size(); size > maxOutput {
			return "", refused("HTML too large")
		}
		view.Slides = append(view.Slides, v)
	}
	var b strings.Builder
	if err := slideTemplate.Execute(&b, view); err != nil {
		return "", err
	}
	// The frame is escaped by html/template; the bodies passed every gate.
	return template.HTML(b.String()), nil
}

// viewSlide renders the Markdown of slide n; footnote ids take the prefix
// s<n>- so no two slides share one.
func viewSlide(s slide, n int, o Options) (slideView, error) {
	v := slideView{N: n, Kind: s.Kind, Term: s.Term, Ordered: s.Order, Start: s.Start}
	prefix := "s" + strconv.Itoa(n) + "-"
	md := func(src string) (template.HTML, error) {
		h, err := renderFragment(src, prefix, o)
		return template.HTML(h), err
	}
	var err error
	switch s.Kind {
	case "cover", "section", "end":
	case "toc":
		for k, t := range s.Items {
			v.TOC = append(v.TOC, tocEntry{Goto: s.Goto[k], Title: t})
		}
	case "tldr", "bullets":
		for _, t := range s.Items {
			h, e := md(t)
			if e != nil {
				return v, e
			}
			v.Items = append(v.Items, h)
		}
	case "code":
		fence := strings.Repeat("`", 60)
		v.Body, err = md(fence + s.Lang + "\n" + s.MD + "\n" + fence)
	case "table-cards":
		for _, row := range s.Rows {
			var card []cardCell
			for _, c := range row {
				t, e := md(c[0])
				if e != nil {
					return v, e
				}
				d, e := md(c[1])
				if e != nil {
					return v, e
				}
				card = append(card, cardCell{t, d})
			}
			v.Cards = append(v.Cards, card)
		}
	case "table-link":
		if u, external, ok := classifyURL(o.ReaderHref + "#" + s.Anchor); ok && !external && o.ReaderHref != "" {
			v.Href = u
		}
	default:
		v.Body, err = md(s.MD)
	}
	return v, err
}

func (v slideView) size() int {
	n := len(v.Body) + len(v.Term)
	for _, h := range v.Items {
		n += len(h)
	}
	for _, c := range v.Cards {
		for _, cell := range c {
			n += len(cell.Term) + len(cell.Desc)
		}
	}
	return n
}
