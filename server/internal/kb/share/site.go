// Package share is the share site of the knowledge base (kb.hoandat.com,
// ADR 0035): outsiders read only what is shared, on a host apart from the
// chat. It has no session, RPC, realtime, MCP or bot route, reads neither
// cookies nor Authorization, and its pages run no script (CSP script-src
// 'none'); HTML comes from package render, which cleans it twice.
//
//	/d/<uuid>          a public document (search engines list it only when
//	                   its owner allowed; noindex otherwise)
//	/d/<uuid>/present  its slides, static HTML and CSS
//	/l/<token>         the document a live secret link opens: never listed,
//	                   never cached, its title kept out of link previews
//	/v/<ticket>        the Office viewer's page for a shared file, when the
//	                   viewer is on (viewer.go)
//	/robots.txt, /sitemap.xml, /healthz
//
// Every other page of the previous knowledge base answers 410 and shows
// nothing. A wrong, expired or revoked link answers like a missing one.
package share

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"app.local/server/internal/auth"
	"app.local/server/internal/kb"
	"app.local/server/internal/ratelimit"
)

// Documents is what the share site reads of the knowledge base
// (*kb.Service): only what is shared.
type Documents interface {
	PublicDocument(ctx context.Context, id string) (kb.SharedDocument, error)
	SharedByToken(ctx context.Context, token string) (kb.SharedDocument, error)
	Sitemap(ctx context.Context, limit int) ([]kb.SitemapEntry, error)
	OpenSharedFile(ctx context.Context, g kb.Grant, id string, use kb.FileUse) (kb.Download, error)
	OpenLegacyImage(ctx context.Context, v kb.Viewer, legacyPath string) (kb.Download, error)
}

// Config is what the share site needs.
type Config struct {
	// Origin is the site's own origin (https://kb.hoandat.com), for
	// canonical addresses and the sitemap.
	Origin string
	KB     Documents
	// Limiter bounds how often one address opens secret links.
	Limiter ratelimit.Limiter
	// TicketKey signs the tickets of a page's files (TicketKey of a server
	// secret, at least 32 bytes).
	TicketKey []byte
	// ViewerOrigin is the Office viewer's host (https://<host>, a
	// registrable domain apart from the chat and this site); empty turns
	// the viewer off: no "View file" link, no /v/ page.
	ViewerOrigin string
	Logger       *slog.Logger
}

// linkOpens is how often one address may open secret links: a guess at a
// token takes a request each.
var linkOpens = ratelimit.Rule{Rate: 30.0 / 60, Burst: 30}

// pageOpens is how often one address may open public pages and slides:
// each is rendered again, so a burst of them would take every render slot.
var pageOpens = ratelimit.Rule{Rate: 120.0 / 60, Burst: 120}

// fileOpens is how often one address may load files and images: a page
// with many images takes one each.
var fileOpens = ratelimit.Rule{Rate: 300.0 / 60, Burst: 300}

type site struct {
	cfg     Config
	origin  *url.URL
	mux     *http.ServeMux
	tickets tickets
	// viewer is the Office viewer's origin, empty when off.
	viewer string
}

// New returns the share site's handler.
func New(cfg Config) (http.Handler, error) {
	u, err := url.Parse(cfg.Origin)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.Path != "" {
		return nil, fmt.Errorf("share: origin must be https://<host>: %q", cfg.Origin)
	}
	if cfg.KB == nil || cfg.Limiter == nil || cfg.Logger == nil || len(cfg.TicketKey) < 32 {
		return nil, errors.New("share: knowledge base, limiter, logger and a ticket key are required")
	}
	viewer, err := viewerOrigin(cfg.ViewerOrigin, cfg.Origin)
	if err != nil {
		return nil, err
	}
	s := &site{cfg: cfg, origin: u, mux: http.NewServeMux(), tickets: tickets{key: cfg.TicketKey, now: time.Now}, viewer: viewer}
	s.mux.HandleFunc("GET /healthz", s.healthz)
	s.mux.HandleFunc("GET /robots.txt", s.robots)
	s.mux.HandleFunc("GET /sitemap.xml", s.sitemap)
	s.mux.HandleFunc("GET "+stylePath, serveStyle)
	s.mux.HandleFunc("GET /d/{id}", s.public)
	s.mux.HandleFunc("GET /d/{id}/present", s.present)
	s.mux.HandleFunc("GET /l/{token}", s.link)
	s.mux.HandleFunc("GET /f/{ticket}", s.download)
	s.mux.HandleFunc("GET /p/{ticket}", s.pdf)
	s.mux.HandleFunc("GET /i/{ticket}", s.image)
	s.mux.HandleFunc("GET /v/{ticket}", s.viewPage)
	s.mux.HandleFunc("GET /content-img/", s.legacyImage)
	s.mux.HandleFunc("/", s.gone)
	return s, nil
}

// ServeHTTP drops the credentials a browser or a client may send before any
// route sees the request, and sets the headers every answer carries.
func (s *site) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	r.Header.Del("Cookie")
	r.Header.Del("Authorization")
	h := w.Header()
	h.Set("Content-Security-Policy", pageCSP)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cross-Origin-Opener-Policy", "same-origin")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), interest-cohort=()")
	h.Set("X-Frame-Options", "DENY")
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		h.Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	s.mux.ServeHTTP(w, r)
}

// pageCSP lets a page load only the site's own style sheet and images:
// no script, frame, form, plugin or base.
const pageCSP = "default-src 'none'; script-src 'none'; style-src 'self'; img-src 'self'; font-src 'none'; " +
	"connect-src 'none'; frame-src 'none'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

func (s *site) healthz(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write([]byte("ok\n"))
}

// robots lets search engines read every page, so they see each page's
// noindex; only the sitemap tells what may be listed.
func (s *site) robots(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=3600")
	_, _ = fmt.Fprintf(w, "User-agent: *\nAllow: /\nSitemap: %s/sitemap.xml\n", s.cfg.Origin)
}

// goneExact and gonePrefixes are pages of the previous knowledge base that
// the share site no longer has.
var (
	goneExact    = map[string]bool{"/": true, "/u": true, "/spaces": true, "/search": true, "/me": true, "/login": true}
	gonePrefixes = []string{"/s/", "/u/", "/spaces/", "/me/", "/admin", "/settings", "/graph", "/canvas", "/drafts"}
)

func (s *site) gone(w http.ResponseWriter, r *http.Request) {
	status := http.StatusNotFound
	if goneExact[r.URL.Path] {
		status = http.StatusGone
	}
	for _, p := range gonePrefixes {
		if strings.HasPrefix(r.URL.Path, p) {
			status = http.StatusGone
		}
	}
	s.notice(w, r, status, "vi")
}

// clientKey is the address an opening counts against, per kind.
func clientKey(kind string, r *http.Request) string {
	return "kb-share-" + kind + ":" + auth.ClientIP(r.RemoteAddr, r.Header)
}
