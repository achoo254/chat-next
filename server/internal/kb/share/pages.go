package share

import (
	"bytes"
	"context"
	"errors"
	"html/template"
	"net/http"
	"strings"
	"time"

	"app.local/server/internal/kb"
	"app.local/server/internal/kb/share/render"
)

// renders bounds the pages rendered at once: goldmark cannot be stopped
// midway, so a burst of large texts would otherwise take every core.
var renders = render.NewLimiter(4)

// renderTimeout is how long a request waits for a render slot.
const renderTimeout = 10 * time.Second

// page is what the reader and slide templates show.
type page struct {
	Lang  string
	Words words
	// Title is the <title>; for a secret link it is the generic one, so a
	// link preview does not show the document's title.
	Title     string
	Heading   string
	Canonical string
	Robots    string
	OGTitle   string
	// Description is the meta description of a public page: the first
	// paragraph of its text (empty for a secret link, which uses the
	// generic words).
	Description string
	Alternate   []alternate
	Author      string
	Updated     string
	Sections    []render.Section
	// Plain is the text shown as it is when the renderer refused it.
	Plain    string
	Deck     template.HTML
	Present  string
	FileName string
	// Download and ViewPDF are the ticketed addresses of the file; Text is
	// its extracted text (TextPartial: some of it could not be read).
	Download string
	ViewPDF  string
	// ViewOffice is the Office viewer's page for the file (empty while
	// the viewer is off); Frame is that page's frame on the viewer host.
	ViewOffice  string
	Frame       string
	Text        string
	TextPartial bool
	Status      int
	Message     string
}

type alternate struct{ Lang, Href string }

// public serves /d/<uuid>.
func (s *site) public(w http.ResponseWriter, r *http.Request) {
	if !s.cfg.Limiter.Allow(pageOpens, clientKey("page", r)) {
		s.notice(w, r, http.StatusTooManyRequests, "vi")
		return
	}
	d, err := s.cfg.KB.PublicDocument(r.Context(), r.PathValue("id"))
	if err != nil {
		s.miss(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "public, max-age=60")
	s.reader(w, r, d)
}

// link serves /l/<token>: never cached, never listed, the token never
// logged (errors are logged without the path).
func (s *site) link(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !s.cfg.Limiter.Allow(linkOpens, clientKey("link", r)) {
		s.notice(w, r, http.StatusTooManyRequests, "vi")
		return
	}
	d, err := s.cfg.KB.SharedByToken(r.Context(), r.PathValue("token"))
	if err != nil {
		s.miss(w, r, err)
		return
	}
	s.reader(w, r, d)
}

// present serves /d/<uuid>/present.
func (s *site) present(w http.ResponseWriter, r *http.Request) {
	if !s.cfg.Limiter.Allow(pageOpens, clientKey("page", r)) {
		s.notice(w, r, http.StatusTooManyRequests, "vi")
		return
	}
	d, err := s.cfg.KB.PublicDocument(r.Context(), r.PathValue("id"))
	if err != nil {
		s.miss(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "public, max-age=60")
	p := s.basePage(d)
	ctx, cancel := context.WithTimeout(r.Context(), renderTimeout)
	defer cancel()
	deck, err := renders.Slides(ctx, d.Title, d.Markdown, s.options(d, p.Words))
	if err != nil {
		if !errors.Is(err, render.ErrRefused) {
			s.fail(w, r, err)
			return
		}
		p.Plain = d.Markdown
	}
	p.Deck = deck
	s.write(w, http.StatusOK, deckTemplate, p)
}

func (s *site) reader(w http.ResponseWriter, r *http.Request, d kb.SharedDocument) {
	p := s.basePage(d)
	if d.File != nil {
		p.FileName, p.Text = d.File.Name, d.Text
		p.TextPartial = d.TextCut || (d.TextStatus != "" && d.TextStatus != "complete")
		if t, ok := s.tickets.issue(d.Grant(), d.File.ID, kb.UseDownload); ok {
			p.Download = "/f/" + t
		}
		if d.File.MIME == "application/pdf" && d.File.PDFCheck == kb.PDFSafe {
			if t, ok := s.tickets.issue(d.Grant(), d.File.ID, kb.UsePDF); ok {
				p.ViewPDF = "/p/" + t
			}
		}
		if s.viewer != "" && officeKind(d.File.Name) != "" {
			if t, ok := s.tickets.issue(d.Grant(), d.File.ID, useViewPage); ok {
				p.ViewOffice = "/v/" + t
				if p.Lang == "en" {
					p.ViewOffice += "?l=en"
				}
			}
		}
	}
	if d.Markdown != "" {
		ctx, cancel := context.WithTimeout(r.Context(), renderTimeout)
		defer cancel()
		out, err := renders.Document(ctx, d.Markdown, s.options(d, p.Words))
		switch {
		case err == nil:
			p.Sections = out.Sections
		case errors.Is(err, render.ErrRefused):
			p.Plain = d.Markdown
		default:
			s.fail(w, r, err)
			return
		}
	}
	s.write(w, http.StatusOK, readerTemplate, p)
}

// basePage fills what every page of a shared document shows.
func (s *site) basePage(d kb.SharedDocument) page {
	lang := d.Lang
	if lang != "en" {
		lang = "vi"
	}
	p := page{Lang: lang, Words: wordsFor(lang), Heading: d.Title, Author: d.AuthorName,
		Updated: d.UpdatedAt.UTC().Format("2006-01-02")}
	if d.ByLink {
		// A secret link is never indexed, and its title stays out of the
		// head that link previews read.
		p.Title, p.OGTitle, p.Robots = p.Words.SharedTitle, p.Words.SharedTitle, "noindex, nofollow, noarchive"
		return p
	}
	p.Title, p.OGTitle = d.Title, d.Title
	p.Description = describe(d.Markdown)
	p.Canonical = s.cfg.Origin + "/d/" + d.ID
	p.Present = "/d/" + d.ID + "/present"
	p.Robots = "noindex, nofollow"
	if d.Indexable {
		p.Robots = "index, follow"
	}
	for lang, id := range d.Translations {
		p.Alternate = append(p.Alternate, alternate{Lang: lang, Href: s.cfg.Origin + "/d/" + id})
	}
	if len(p.Alternate) > 0 {
		p.Alternate = append(p.Alternate, alternate{Lang: lang, Href: p.Canonical})
	}
	return p
}

// options link [[ ]] titles to public documents only, and images to the
// document's own stored images through tickets (any other image shows as
// its alt text).
func (s *site) options(d kb.SharedDocument, wd words) render.Options {
	o := render.Options{
		ResolveWiki: func(title string) (string, bool) {
			id, ok := d.PublicLinks[title]
			if !ok {
				return "", false
			}
			return "/d/" + id, true
		},
		ResolveImage: func(src string) (string, bool) {
			id, ok := d.Images[src]
			if !ok {
				return "", false
			}
			t, ok := s.tickets.issue(d.Grant(), id, kb.UseImage)
			return "/i/" + t, ok
		},
		Labels: wd.Render,
	}
	if !d.ByLink {
		o.ReaderHref = "/d/" + d.ID
	}
	return o
}

// miss answers a document that is not there for this request: missing,
// private, expired and revoked alike.
func (s *site) miss(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, kb.ErrNotFound):
		s.notice(w, r, http.StatusNotFound, "vi")
	case errors.Is(err, kb.ErrClosed):
		s.notice(w, r, http.StatusServiceUnavailable, "vi")
	default:
		s.fail(w, r, err)
	}
}

// fail logs an unexpected error without the request's path (it may hold a
// token) and answers 500.
func (s *site) fail(w http.ResponseWriter, r *http.Request, err error) {
	route := "other"
	switch {
	case strings.HasPrefix(r.URL.Path, "/l/"):
		route = "link"
	case strings.HasPrefix(r.URL.Path, "/d/"):
		route = "document"
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		// Busy render slots or a client gone: no error worth paging on.
		s.cfg.Logger.Warn("share page timed out", "route", route)
		s.notice(w, r, http.StatusServiceUnavailable, "vi")
		return
	}
	s.cfg.Logger.Error("share page failed", "route", route, "err", err)
	s.notice(w, r, http.StatusInternalServerError, "vi")
}

// notice writes a short page for a status: nothing of any document.
func (s *site) notice(w http.ResponseWriter, _ *http.Request, status int, lang string) {
	wd := wordsFor(lang)
	w.Header().Set("Cache-Control", "no-store")
	s.write(w, status, noticeTemplate, page{Lang: lang, Words: wd, Title: wd.SiteName, Robots: "noindex",
		Status: status, Message: wd.message(status)})
}

func (s *site) write(w http.ResponseWriter, status int, t *template.Template, p page) {
	var buf bytes.Buffer
	if err := t.Execute(&buf, p); err != nil {
		s.cfg.Logger.Error("share page template failed", "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(buf.Bytes())
}
