package share

import (
	"errors"
	"io"
	"net/http"
	"strings"

	"app.local/server/internal/kb"
)

// The file routes of the share site, each answering one ticket use:
//
//	/f/<ticket>  the shown version's file, as an attachment
//	/p/<ticket>  the same PDF shown in place, when checked safe
//	/i/<ticket>  an image of the shown Markdown
//	/content-img/<path>  an image address of the previous knowledge base,
//	             while a public document still uses it
//
// Bodies are the stored bytes under their stored type, never sniffed, in a
// sandbox; tickets are never logged.

func (s *site) download(w http.ResponseWriter, r *http.Request) {
	s.serveFile(w, r, kb.UseDownload)
}

func (s *site) pdf(w http.ResponseWriter, r *http.Request) {
	s.serveFile(w, r, kb.UsePDF)
}

func (s *site) image(w http.ResponseWriter, r *http.Request) {
	s.serveFile(w, r, kb.UseImage)
}

func (s *site) serveFile(w http.ResponseWriter, r *http.Request, use kb.FileUse) {
	w.Header().Set("Cache-Control", "no-store")
	if !s.cfg.Limiter.Allow(fileOpens, clientKey("file", r)) {
		s.notice(w, r, http.StatusTooManyRequests, "vi")
		return
	}
	g, id, err := s.tickets.open(r.PathValue("ticket"), use)
	if err != nil {
		status := http.StatusNotFound
		if errors.Is(err, errTicketExpired) {
			status = http.StatusGone
		}
		s.fileNotice(w, r, status)
		return
	}
	dl, err := s.cfg.KB.OpenSharedFile(r.Context(), g, id, use)
	if err != nil {
		switch {
		case errors.Is(err, kb.ErrNotFound), errors.Is(err, kb.ErrPDFBlocked):
			s.fileNotice(w, r, http.StatusNotFound)
		default:
			s.miss(w, r, err)
		}
		return
	}
	s.send(w, r, dl, use)
}

// legacyImage serves an old image address while a public document uses it.
func (s *site) legacyImage(w http.ResponseWriter, r *http.Request) {
	if !s.cfg.Limiter.Allow(fileOpens, clientKey("file", r)) {
		s.notice(w, r, http.StatusTooManyRequests, "vi")
		return
	}
	// The address as the article wrote it: escapes such as %20 kept.
	dl, err := s.cfg.KB.OpenLegacyImage(r.Context(), kb.Guest, r.URL.EscapedPath())
	if err != nil {
		if errors.Is(err, kb.ErrNotFound) || errors.Is(err, kb.ErrInvalid) {
			http.NotFound(w, r)
			return
		}
		s.miss(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "public, max-age=300")
	s.send(w, r, dl, kb.UseImage)
}

func (s *site) send(w http.ResponseWriter, r *http.Request, dl kb.Download, use kb.FileUse) {
	defer func() { _ = dl.Body.Close() }()
	h := w.Header()
	cache := h.Get("Cache-Control")
	switch use {
	case kb.UsePDF:
		kb.SetInlinePDFHeaders(h, dl.File)
	case kb.UseImage:
		if !strings.HasPrefix(dl.File.MIME, "image/") {
			http.NotFound(w, r)
			return
		}
		kb.SetDownloadHeaders(h, dl.File)
		h.Set("Content-Disposition", strings.Replace(h.Get("Content-Disposition"), "attachment", "inline", 1))
	default:
		kb.SetDownloadHeaders(h, dl.File)
	}
	// Tickets are short-lived and links revocable: nothing is kept.
	h.Set("Cache-Control", cache)
	if r.Method == http.MethodHead {
		return
	}
	if _, err := io.Copy(w, dl.Body); err != nil {
		s.cfg.Logger.Warn("share file cut short", "use", int(use))
	}
}

// fileNotice is a short page for a file that does not open: an expired
// ticket asks for a reload of the page.
func (s *site) fileNotice(w http.ResponseWriter, r *http.Request, status int) {
	wd := wordsFor("vi")
	msg := wd.NotFound
	if status == http.StatusGone {
		msg = wd.Expired
	}
	s.write(w, status, noticeTemplate, page{Lang: "vi", Words: wd, Title: wd.SiteName, Robots: "noindex", Status: status, Message: msg})
}
