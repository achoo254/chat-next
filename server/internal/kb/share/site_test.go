package share

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"app.local/server/internal/kb"
	"app.local/server/internal/ratelimit"
)

const (
	pubID  = "0b7e1c1e-1a2b-4c3d-8e9f-0123456789ab"
	linkID = "1c8f2d2f-2b3c-4d4e-9fa0-123456789abc"
	token  = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd"
)

// fakeDocs holds one public document and one shared by a secret link.
type fakeDocs struct {
	public, byLink kb.SharedDocument
	err            error
	// files are the stored files by id; revoked makes every grant fail.
	files   map[string]fakeFile
	revoked bool
}

type fakeFile struct {
	info kb.FileInfo
	body string
	// grant is the grant the file opens for, use what for.
	grant kb.Grant
	use   kb.FileUse
}

func (f *fakeDocs) OpenSharedFile(_ context.Context, g kb.Grant, id string, use kb.FileUse) (kb.Download, error) {
	ff, ok := f.files[id]
	if !ok || f.revoked || ff.grant != g || (ff.use == kb.UseImage) != (use == kb.UseImage) {
		return kb.Download{}, kb.ErrNotFound
	}
	return kb.Download{File: ff.info, Body: io.NopCloser(strings.NewReader(ff.body))}, nil
}

func (f *fakeDocs) OpenLegacyImage(_ context.Context, v kb.Viewer, path string) (kb.Download, error) {
	if v != kb.Guest || path != "/content-img/cong-khai.png" {
		return kb.Download{}, kb.ErrNotFound
	}
	return kb.Download{File: kb.FileInfo{Name: "a.png", MIME: "image/png", Size: 3}, Body: io.NopCloser(strings.NewReader("png"))}, nil
}

func (f *fakeDocs) PublicDocument(_ context.Context, id string) (kb.SharedDocument, error) {
	if f.err != nil {
		return kb.SharedDocument{}, f.err
	}
	if id != f.public.ID {
		return kb.SharedDocument{}, kb.ErrNotFound
	}
	return f.public, nil
}

func (f *fakeDocs) SharedByToken(_ context.Context, t string) (kb.SharedDocument, error) {
	if t != token {
		return kb.SharedDocument{}, kb.ErrNotFound
	}
	return f.byLink, nil
}

func (f *fakeDocs) Sitemap(context.Context, int) ([]kb.SitemapEntry, error) {
	if !f.public.Indexable {
		return nil, nil
	}
	return []kb.SitemapEntry{{ID: f.public.ID, Lang: "vi", UpdatedAt: f.public.UpdatedAt}}, nil
}

func newSite(t *testing.T, docs *fakeDocs, logs io.Writer) http.Handler {
	t.Helper()
	h, err := New(Config{Origin: "https://kb.example", KB: docs, Limiter: ratelimit.NewMemory(), TicketKey: TicketKey([]byte("test secret")),
		Logger: slog.New(slog.NewTextHandler(logs, nil))})
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func docs() *fakeDocs {
	at := time.Date(2026, 12, 2, 0, 0, 0, 0, time.UTC)
	return &fakeDocs{
		public: kb.SharedDocument{ID: pubID, Title: "Bài <công khai>", Lang: "vi", IsPublic: true, Indexable: true,
			Version: 1, UpdatedAt: at, Markdown: "## Một\n\nxem [[Đích]] và [[Kín]] <script>alert(1)</script>\n\n## Hai\n\n- a\n",
			PublicLinks: map[string]string{"Đích": linkID}, Translations: map[string]string{"en": linkID}},
		byLink: kb.SharedDocument{ID: linkID, Title: "Tiêu đề bí mật", Lang: "vi", ByLink: true, Version: 2,
			UpdatedAt: at, Markdown: "nội dung riêng", PublicLinks: map[string]string{}},
	}
}

func get(h http.Handler, path string, header ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodGet, path, nil)
	r.RemoteAddr = "127.0.0.1:5000"
	for i := 0; i+1 < len(header); i += 2 {
		r.Header.Set(header[i], header[i+1])
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestPublicPage(t *testing.T) {
	h := newSite(t, docs(), io.Discard)
	w := get(h, "/d/"+pubID)
	body := w.Body.String()
	if w.Code != http.StatusOK {
		t.Fatalf("status %d", w.Code)
	}
	for _, want := range []string{
		`<title>Bài &lt;công khai&gt;</title>`, `content="index, follow"`, `<link rel="canonical" href="https://kb.example/d/` + pubID,
		`hreflang="en" href="https://kb.example/d/` + linkID, `href="/d/` + linkID, `id="mot"`, `href="/d/` + pubID + `/present"`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("missing %q", want)
		}
	}
	for _, bad := range []string{"<script", "[[", "alert(1)</script>"} {
		if strings.Contains(body, bad) {
			t.Errorf("page holds %q", bad)
		}
	}
	csp := w.Header().Get("Content-Security-Policy")
	if !strings.Contains(csp, "script-src 'none'") || !strings.Contains(csp, "frame-ancestors 'none'") {
		t.Fatalf("CSP %q", csp)
	}
	if w.Header().Get("Referrer-Policy") != "no-referrer" || w.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatal("missing security headers")
	}
	if w.Header().Get("Set-Cookie") != "" {
		t.Fatal("the share site set a cookie")
	}
}

func TestNotIndexableHasNoindex(t *testing.T) {
	d := docs()
	d.public.Indexable = false
	w := get(newSite(t, d, io.Discard), "/d/"+pubID)
	if !strings.Contains(w.Body.String(), `content="noindex, nofollow"`) {
		t.Fatal("a public document not listed lacks noindex")
	}
	if s := get(newSite(t, d, io.Discard), "/sitemap.xml").Body.String(); strings.Contains(s, pubID) {
		t.Fatal("the sitemap lists a document its owner did not allow")
	}
}

// A secret link shows the document but keeps its title out of the head,
// is never cached or indexed, and its token is never logged.
func TestSecretLink(t *testing.T) {
	var logs strings.Builder
	d := docs()
	h := newSite(t, d, &logs)
	w := get(h, "/l/"+token)
	body := w.Body.String()
	if w.Code != http.StatusOK || !strings.Contains(body, "nội dung riêng") {
		t.Fatalf("status %d", w.Code)
	}
	headEnd := strings.Index(body, "</head>")
	if strings.Contains(body[:headEnd], "Tiêu đề bí mật") || strings.Contains(body, "og:url") || strings.Contains(body, "canonical") ||
		!strings.Contains(body[:headEnd], `og:title" content="Tài liệu được chia sẻ"`) {
		t.Fatal("the head shows the title of a secret link")
	}
	if !strings.Contains(body, "noindex") || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("a secret link may be cached or indexed")
	}
	// The secret link never opens /d/ nor its slides.
	if get(h, "/d/"+linkID).Code != http.StatusNotFound || get(h, "/d/"+linkID+"/present").Code != http.StatusNotFound {
		t.Fatal("a secret link opened /d/")
	}
	wrong := get(h, "/l/"+strings.ToUpper(token))
	if wrong.Code != http.StatusNotFound || strings.Contains(wrong.Body.String(), "Tiêu đề") {
		t.Fatal("a wrong token tells something")
	}
	d.err = context.DeadlineExceeded
	get(h, "/d/"+pubID)
	if strings.Contains(logs.String(), token) || strings.Contains(logs.String(), pubID) {
		t.Fatalf("logged a path: %s", logs.String())
	}
}

func TestLinkOpensAreLimited(t *testing.T) {
	h := newSite(t, docs(), io.Discard)
	limited := false
	for range 40 {
		if get(h, "/l/x", "X-Real-IP", "203.0.113.9").Code == http.StatusTooManyRequests {
			limited = true
		}
	}
	if !limited {
		t.Fatal("secret link guesses are not limited")
	}
	if get(h, "/l/"+token, "X-Real-IP", "203.0.113.10").Code != http.StatusOK {
		t.Fatal("another address was limited")
	}
	pages := false
	for range 130 {
		if get(h, "/d/"+pubID, "X-Real-IP", "203.0.113.11").Code == http.StatusTooManyRequests {
			pages = true
		}
	}
	if !pages {
		t.Fatal("public page opens are not limited")
	}
}

// The chat's routes do not exist here, credentials are dropped, and pages
// of the previous knowledge base are gone.
func TestOnlyShareRoutes(t *testing.T) {
	h := newSite(t, docs(), io.Discard)
	for _, path := range []string{"/rpc/app.v1.KbService/GetKbDocument", "/ws", "/mcp", "/auth/login", "/bot/x", "/hook/x",
		"/machine-api/x", "/f/x", "/d/x%2f..%2f..%2frpc", "/d/" + pubID + "/../../rpc", "/.well-known/oauth-protected-resource"} {
		w := get(h, path, "Cookie", "__Host-session=x", "Authorization", "Bearer x")
		// A path with ".." is redirected to its clean form on this host.
		if w.Code != http.StatusNotFound && w.Code != http.StatusGone && w.Code != http.StatusMovedPermanently &&
			w.Code != http.StatusTemporaryRedirect {
			t.Errorf("%s: %d", path, w.Code)
		}
		if w.Header().Get("Set-Cookie") != "" {
			t.Errorf("%s set a cookie", path)
		}
	}
	for _, path := range []string{"/", "/search", "/s/abc", "/spaces"} {
		if w := get(h, path); w.Code != http.StatusGone {
			t.Errorf("%s: %d, want 410", path, w.Code)
		}
	}
	r := httptest.NewRequest(http.MethodPost, "/d/"+pubID, nil)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST: %d", w.Code)
	}
	if get(h, "/healthz").Code != http.StatusOK || get(h, "/robots.txt").Code != http.StatusOK || get(h, stylePath).Code != http.StatusOK {
		t.Fatal("a site route is missing")
	}
}

func TestSlides(t *testing.T) {
	w := get(newSite(t, docs(), io.Discard), "/d/"+pubID+"/present")
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `class="deck"`) || strings.Contains(w.Body.String(), "<script") {
		t.Fatalf("slides: %d", w.Code)
	}
}

// A text the renderer refuses shows as plain text, never an error page.
func TestRefusedTextIsPlain(t *testing.T) {
	d := docs()
	d.public.Markdown = strings.Repeat(">", 200) + " x"
	w := get(newSite(t, d, io.Discard), "/d/"+pubID)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `class="plain"`) {
		t.Fatalf("refused text: %d", w.Code)
	}
}
