package share

import (
	"embed"
	"encoding/json"
	"errors"
	"html/template"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"

	"app.local/server/internal/kb"
)

// The Office viewer (ADR 0035, spike S12) shows a shared Word, Excel or
// PowerPoint file to outsiders without running any of it on the share site:
//
//	share site   /v/<ticket>  a page with the file's name, its download and
//	                          a frame, sandbox="allow-scripts" only
//	viewer host  /o/<ticket>  the frame: origin null (CSP sandbox), scripts
//	                          only from /a/, network only to its one file
//	             /f/<ticket>  that file, rewritten to what it shows
//	                          (kb.UseOfficeView), CORS * without credentials
//	             /a/<name>    the viewer's public code (viewer/dist)
//
// The viewer host is a registrable domain apart from the chat and the share
// site, so a script that breaks out of Silurus reaches no cookie or storage
// of theirs. Frame and file tickets last a minute; the page's lasts as long
// as its download. Nothing here is ever redirected: CSP does not check the
// path after a redirect. Turning the viewer off (no ViewerOrigin) hides its
// links and stops its routes, never the download.

//go:embed viewer/dist
var viewerDist embed.FS

// viewerAssets is the built viewer: guard.js, viewer.js, their chunks, the
// workers and the parsers' WebAssembly.
var viewerAssets, _ = fs.Sub(viewerDist, "viewer/dist")

// officeKind is the viewer's kind of a file name, "" when it shows none.
func officeKind(name string) string {
	switch k := strings.ToLower(strings.TrimPrefix(path.Ext(name), ".")); k {
	case "docx", "xlsx", "pptx":
		return k
	}
	return ""
}

// viewPage serves /v/<ticket> on the share site.
func (s *site) viewPage(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if s.viewer == "" {
		s.notice(w, r, http.StatusNotFound, "vi")
		return
	}
	if !s.cfg.Limiter.Allow(pageOpens, clientKey("page", r)) {
		s.notice(w, r, http.StatusTooManyRequests, "vi")
		return
	}
	lang := langOf(r)
	g, id, err := s.tickets.open(r.PathValue("ticket"), useViewPage)
	if err != nil {
		s.ticketNotice(w, err, lang)
		return
	}
	// The grant is checked again here, so a revoked link shows nothing.
	dl, err := s.cfg.KB.OpenSharedFile(r.Context(), g, id, kb.UseDownload)
	if err != nil {
		s.fileMiss(w, r, err, lang)
		return
	}
	_ = dl.Body.Close()
	kind := officeKind(dl.File.Name)
	frame, ok1 := s.tickets.issue(g, id, useFrame)
	download, ok2 := s.tickets.issue(g, id, kb.UseDownload)
	if kind == "" || !ok1 || !ok2 {
		s.notice(w, r, http.StatusNotFound, lang)
		return
	}
	wd := wordsFor(lang)
	w.Header().Set("Content-Security-Policy", strings.Replace(pageCSP, "frame-src 'none'", "frame-src "+s.viewer+"/o/", 1))
	s.write(w, http.StatusOK, viewTemplate, page{Lang: lang, Words: wd, Title: wd.SharedTitle, Robots: "noindex, nofollow",
		Heading: dl.File.Name, FileName: dl.File.Name, Download: "/f/" + download,
		Frame: s.viewer + "/o/" + frame + "?l=" + lang})
}

// langOf is the language a viewer page asks for: Vietnamese unless English.
func langOf(r *http.Request) string {
	if r.URL.Query().Get("l") == "en" {
		return "en"
	}
	return "vi"
}

// ticketNotice answers a ticket that does not open: an expired one asks for
// a reload of the document's page.
func (s *site) ticketNotice(w http.ResponseWriter, err error, lang string) {
	wd := wordsFor(lang)
	status, msg := http.StatusNotFound, wd.NotFound
	if errors.Is(err, errTicketExpired) {
		status, msg = http.StatusGone, wd.ViewExpired
	}
	w.Header().Set("Cache-Control", "no-store")
	s.write(w, status, noticeTemplate, page{Lang: lang, Words: wd, Title: wd.SiteName, Robots: "noindex", Status: status, Message: msg})
}

func (s *site) fileMiss(w http.ResponseWriter, r *http.Request, err error, lang string) {
	if errors.Is(err, kb.ErrNotFound) {
		s.notice(w, r, http.StatusNotFound, lang)
		return
	}
	s.miss(w, r, err)
}

// viewerHost is the viewer host's handler.
type viewerHost struct {
	site *site
	mux  *http.ServeMux
}

// NewViewer returns the handler of the Office viewer's host
// (cfg.ViewerOrigin), for the same knowledge base and ticket key as the
// share site's handler New returns.
func NewViewer(cfg Config) (http.Handler, error) {
	if cfg.ViewerOrigin == "" {
		return nil, errors.New("share: the viewer needs its origin")
	}
	h, err := New(cfg)
	if err != nil {
		return nil, err
	}
	v := &viewerHost{site: h.(*site), mux: http.NewServeMux()}
	v.mux.HandleFunc("GET /healthz", v.site.healthz)
	v.mux.HandleFunc("GET /o/{ticket}", v.frame)
	v.mux.HandleFunc("GET /f/{ticket}", v.file)
	v.mux.HandleFunc("GET /a/{name}", v.asset)
	v.mux.HandleFunc("GET /a/assets/{name}", v.asset)
	v.mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		http.Error(w, "not found", http.StatusNotFound)
	})
	return v, nil
}

// ServeHTTP drops credentials and sets what every answer of the viewer
// host carries; each route adds its own policy.
func (v *viewerHost) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	r.Header.Del("Cookie")
	r.Header.Del("Authorization")
	h := w.Header()
	h.Set("Content-Security-Policy", pageCSP)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-DNS-Prefetch-Control", "off")
	h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), display-capture=(), usb=(), serial=(), hid=(), bluetooth=(), payment=(), interest-cohort=()")
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		h.Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	v.mux.ServeHTTP(w, r)
}

// frameCSP is the frame's policy for one file ticket: sandboxed (origin
// null), scripts from /a/ only, network to that one file and /a/, embedded
// by the share site only. webrtc 'block' is kept, though guard.js is what
// removes WebRTC where browsers ignore it.
func frameCSP(viewer, share, fileTicket string) string {
	return "sandbox allow-scripts; default-src 'none'; script-src " + viewer + "/a/ 'wasm-unsafe-eval'; worker-src blob:; " +
		"connect-src " + viewer + "/f/" + fileTicket + " " + viewer + "/a/; style-src 'none'; img-src blob: data:; font-src blob: data:; " +
		"frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors " + share + "; webrtc 'block'"
}

// viewSettings is what viewer.js reads from <meta name="kb-view">.
type viewSettings struct {
	File string            `json:"file"`
	Kind string            `json:"kind"`
	Text map[string]string `json:"text"`
}

// frame serves /o/<ticket>: the page that runs the viewer for one file.
func (v *viewerHost) frame(w http.ResponseWriter, r *http.Request) {
	s := v.site
	w.Header().Set("Cache-Control", "no-store")
	lang := langOf(r)
	wd := wordsFor(lang)
	if !s.cfg.Limiter.Allow(pageOpens, clientKey("view", r)) {
		v.plain(w, http.StatusTooManyRequests, wd.TooMany)
		return
	}
	g, id, err := s.tickets.open(r.PathValue("ticket"), useFrame)
	if err != nil {
		v.plain(w, http.StatusForbidden, wd.ViewExpired)
		return
	}
	dl, err := s.cfg.KB.OpenSharedFile(r.Context(), g, id, kb.UseDownload)
	if err != nil {
		if !errors.Is(err, kb.ErrNotFound) {
			s.cfg.Logger.Error("viewer frame failed", "err", err)
		}
		v.plain(w, http.StatusForbidden, wd.ViewExpired)
		return
	}
	_ = dl.Body.Close()
	kind := officeKind(dl.File.Name)
	file, ok := s.tickets.issue(g, id, kb.UseOfficeView)
	if kind == "" || !ok {
		v.plain(w, http.StatusForbidden, wd.NotFound)
		return
	}
	settings, err := json.Marshal(viewSettings{File: s.viewer + "/f/" + file, Kind: kind, Text: map[string]string{
		"expired": wd.ViewExpired, "failed": wd.ViewFailed, "zoomIn": wd.ZoomIn, "zoomOut": wd.ZoomOut}})
	if err != nil {
		v.plain(w, http.StatusInternalServerError, wd.Failed)
		return
	}
	w.Header().Set("Content-Security-Policy", frameCSP(s.viewer, s.cfg.Origin, file))
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_ = frameTemplate.Execute(w, struct {
		Lang     string
		Settings string
	}{lang, string(settings)})
}

// plain is a short text answer of the viewer host: the frame shows it in
// place of the file.
func (v *viewerHost) plain(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'")
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write([]byte(msg + "\n"))
}

// file serves /f/<ticket>: the file as the viewer gets it, to the
// sandboxed frame (origin null), which sends no credentials.
func (v *viewerHost) file(w http.ResponseWriter, r *http.Request) {
	s := v.site
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("Cross-Origin-Resource-Policy", "cross-origin")
	if !s.cfg.Limiter.Allow(fileOpens, clientKey("view-file", r)) {
		http.Error(w, "too many requests", http.StatusTooManyRequests)
		return
	}
	g, id, err := s.tickets.open(r.PathValue("ticket"), kb.UseOfficeView)
	if err != nil {
		http.Error(w, "expired", http.StatusForbidden)
		return
	}
	dl, err := s.cfg.KB.OpenSharedFile(r.Context(), g, id, kb.UseOfficeView)
	switch {
	case errors.Is(err, kb.ErrNotFound):
		http.Error(w, "expired", http.StatusForbidden)
		return
	case errors.Is(err, kb.ErrNotViewable):
		http.Error(w, "not shown", http.StatusUnprocessableEntity)
		return
	case err != nil:
		s.cfg.Logger.Error("viewer file failed", "err", err)
		http.Error(w, "failed", http.StatusInternalServerError)
		return
	}
	defer func() { _ = dl.Body.Close() }()
	kb.SetDownloadHeaders(h, dl.File)
	h.Set("Content-Type", "application/octet-stream")
	h.Set("Cache-Control", "no-store")
	if r.Method == http.MethodHead {
		return
	}
	if _, err := io.Copy(w, dl.Body); err != nil {
		s.cfg.Logger.Warn("viewer file cut short")
	}
}

// assetTypes are the files /a/ serves, by extension; nothing else of the
// build (checksums, notices) is served there.
var assetTypes = map[string]string{".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".wasm": "application/wasm"}

// assetModTime is when every asset counts as modified: they change only with
// a new server.
var assetModTime = time.Unix(0, 0)

// asset serves /a/<name> and /a/assets/<name>: the viewer's public code,
// to any origin.
func (v *viewerHost) asset(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	ctype, ok := assetTypes[path.Ext(name)]
	if !ok || name != path.Base(name) || strings.HasPrefix(name, ".") {
		http.NotFound(w, r)
		return
	}
	file := name
	if strings.HasPrefix(r.URL.Path, "/a/assets/") {
		file = "assets/" + name
	}
	f, err := viewerAssets.Open(file)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer func() { _ = f.Close() }()
	h := w.Header()
	h.Set("Content-Type", ctype)
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("Cross-Origin-Resource-Policy", "cross-origin")
	// Chunks are named by their content; the entry points and the
	// WebAssembly are not, so they are kept a short while.
	if strings.HasPrefix(name, "c-") {
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		h.Set("Cache-Control", "public, max-age=300")
	}
	rs, ok := f.(interface {
		Read([]byte) (int, error)
		Seek(int64, int) (int64, error)
	})
	if !ok {
		http.NotFound(w, r)
		return
	}
	http.ServeContent(w, r, name, assetModTime, rs)
}

func init() {
	_ = mime.AddExtensionType(".mjs", "text/javascript")
}

// viewerOrigin checks the viewer's origin against the share site's.
func viewerOrigin(raw, shareOrigin string) (string, error) {
	if raw == "" {
		return "", nil
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.Path != "" || u.RawQuery != "" {
		return "", errors.New("share: the viewer's origin must be https://<host>")
	}
	o := "https://" + strings.ToLower(u.Host)
	if o == strings.ToLower(shareOrigin) {
		return "", errors.New("share: the viewer needs a host of its own")
	}
	return o, nil
}

var frameTemplate = template.Must(template.New("frame").Parse(`<!doctype html>
<html lang="{{.Lang}}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<meta name="kb-view" content="{{.Settings}}">
<script src="/a/guard.js" crossorigin="anonymous"></script>
<script type="module" src="/a/viewer.js" crossorigin="anonymous"></script>
</head>
<body><div id="v"></div></body>
</html>
`))

var viewTemplate = template.Must(template.New("view").Parse(head + `<body class="viewing">
<main class="viewer">
<header>
<p class="site">{{.Words.SiteName}}</p>
<h1>{{.Heading}}</h1>
<p class="actions"><a href="{{.Download}}" download>{{.Words.Download}}</a></p>
</header>
<iframe src="{{.Frame}}" sandbox="allow-scripts" referrerpolicy="no-referrer" title="{{.FileName}}"></iframe>
<p class="note">{{.Words.ViewNote}}</p>
</main>
</body>
</html>
`))
