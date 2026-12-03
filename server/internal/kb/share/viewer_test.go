package share

import (
	"encoding/json"
	"html"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"testing"
	"time"

	"app.local/server/internal/kb"
	"app.local/server/internal/ratelimit"
)

const viewerOrig = "https://view.example-other"

// officeDocs is a public document holding a Word file.
func officeDocs() *fakeDocs {
	d := docs()
	d.public.File = &kb.FileInfo{ID: fileID, Name: "Báo cáo.DOCX", MIME: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", Size: 4}
	d.files = map[string]fakeFile{fileID: {info: *d.public.File, body: "docx", grant: d.public.Grant()}}
	return d
}

// viewerPair is the share site and the viewer host on one ticket key and
// clock.
func viewerPair(t *testing.T, d *fakeDocs, now func() time.Time) (http.Handler, http.Handler) {
	t.Helper()
	cfg := Config{Origin: "https://kb.example", KB: d, Limiter: ratelimit.NewMemory(), TicketKey: TicketKey([]byte("test secret")),
		ViewerOrigin: viewerOrig, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	sh, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	vh, err := NewViewer(cfg)
	if err != nil {
		t.Fatal(err)
	}
	sh.(*site).tickets.now = now
	vh.(*viewerHost).site.tickets.now = now
	return sh, vh
}

var (
	viewHref  = regexp.MustCompile(`href="(/v/[A-Za-z0-9_-]+)"`)
	frameSrc  = regexp.MustCompile(`<iframe src="` + regexp.QuoteMeta(viewerOrig) + `(/o/[A-Za-z0-9_-]+)\?l=vi" sandbox="allow-scripts"`)
	metaState = regexp.MustCompile(`<meta name="kb-view" content="([^"]+)">`)
)

// The document page links the viewer; its page frames /o/, which runs the
// viewer on one file ticket that /f/ answers with the rewritten file.
func TestOfficeViewerFlow(t *testing.T) {
	d := officeDocs()
	now := time.Now()
	sh, vh := viewerPair(t, d, func() time.Time { return now })

	m := viewHref.FindStringSubmatch(get(sh, "/d/"+pubID).Body.String())
	if m == nil {
		t.Fatal("no view link on the document page")
	}
	w := get(sh, m[1])
	if w.Code != http.StatusOK {
		t.Fatalf("view page %d", w.Code)
	}
	csp := w.Header().Get("Content-Security-Policy")
	if !strings.Contains(csp, "frame-src "+viewerOrig+"/o/;") || !strings.Contains(csp, "script-src 'none'") {
		t.Fatalf("view page CSP %q", csp)
	}
	if strings.Contains(w.Body.String(), "<script") || !strings.Contains(w.Body.String(), `href="/f/`) {
		t.Fatal("view page runs a script or lacks the download")
	}
	f := frameSrc.FindStringSubmatch(w.Body.String())
	if f == nil {
		t.Fatalf("no sandboxed frame: %s", w.Body.String())
	}

	fw := get(vh, f[1])
	if fw.Code != http.StatusOK {
		t.Fatalf("frame %d", fw.Code)
	}
	st := metaState.FindStringSubmatch(fw.Body.String())
	if st == nil {
		t.Fatal("frame has no settings")
	}
	var set viewSettings
	if err := json.Unmarshal([]byte(html.UnescapeString(st[1])), &set); err != nil {
		t.Fatal(err)
	}
	if set.Kind != "docx" || !strings.HasPrefix(set.File, viewerOrig+"/f/") {
		t.Fatalf("settings %+v", set)
	}
	fileTicket := strings.TrimPrefix(set.File, viewerOrig+"/f/")
	fcsp := fw.Header().Get("Content-Security-Policy")
	for _, want := range []string{"sandbox allow-scripts;", "connect-src " + set.File + " " + viewerOrig + "/a/;",
		"script-src " + viewerOrig + "/a/ 'wasm-unsafe-eval';", "frame-ancestors https://kb.example;", "style-src 'none'"} {
		if !strings.Contains(fcsp, want) {
			t.Errorf("frame CSP lacks %q: %s", want, fcsp)
		}
	}
	if strings.Contains(fcsp, "allow-same-origin") || fw.Header().Get("X-Frame-Options") != "" {
		t.Fatal("frame may run same-origin or cannot be framed")
	}

	file := get(vh, "/f/"+fileTicket, "Cookie", "s=1")
	if file.Code != http.StatusOK || file.Body.String() != "docx" {
		t.Fatalf("file %d %q", file.Code, file.Body.String())
	}
	h := file.Header()
	if h.Get("Access-Control-Allow-Origin") != "*" || h.Get("Access-Control-Allow-Credentials") != "" ||
		h.Get("Cross-Origin-Resource-Policy") != "cross-origin" || h.Get("Cache-Control") != "no-store" {
		t.Fatalf("file headers %v", h)
	}

	// Tickets are for one use and one route.
	if get(vh, "/f/"+strings.TrimPrefix(f[1], "/o/")).Code != http.StatusForbidden {
		t.Fatal("a frame ticket opened the file")
	}
	if get(vh, "/o/"+fileTicket).Code != http.StatusForbidden {
		t.Fatal("a file ticket opened the frame")
	}
	if get(sh, f[1]).Code == http.StatusOK || get(vh, m[1]).Code == http.StatusOK {
		t.Fatal("a route answered on the other host")
	}

	// A minute later the frame and file tickets are gone, the page's not.
	now = now.Add(61 * time.Second)
	if get(vh, f[1]).Code != http.StatusForbidden || get(vh, "/f/"+fileTicket).Code != http.StatusForbidden {
		t.Fatal("a viewer ticket outlived its minute")
	}
	if get(sh, m[1]).Code != http.StatusOK {
		t.Fatal("the view page expired with its frame")
	}

	// Revoking the share stops every route at once.
	d.revoked = true
	if get(sh, m[1]).Code != http.StatusNotFound {
		t.Fatal("a revoked share still shows its view page")
	}
}

// Off, nothing of the viewer shows and /v/ answers nothing; the download
// stays.
func TestOfficeViewerOff(t *testing.T) {
	d := officeDocs()
	h := newSite(t, d, io.Discard)
	body := get(h, "/d/"+pubID).Body.String()
	if strings.Contains(body, `href="/v/`) {
		t.Fatal("view link while the viewer is off")
	}
	download, _, _ := hrefs(t, body)
	if download == "" || get(h, download).Code != http.StatusOK {
		t.Fatal("the download stopped with the viewer off")
	}
}

// A PDF or other file gets no view link; a viewer on the share site's own
// host is refused.
func TestOfficeViewerLimits(t *testing.T) {
	d := fileDocs()
	sh, _ := viewerPair(t, d, time.Now)
	if strings.Contains(get(sh, "/d/"+pubID).Body.String(), `href="/v/`) {
		t.Fatal("a PDF got the Office viewer")
	}
	_, err := NewViewer(Config{Origin: "https://kb.example", KB: d, Limiter: ratelimit.NewMemory(),
		TicketKey: TicketKey([]byte("test secret")), ViewerOrigin: "https://KB.example", Logger: slog.Default()})
	if err == nil {
		t.Fatal("a viewer on the share site's host was accepted")
	}
}

// /a/ serves the built viewer's code and WebAssembly to any origin, and
// nothing else of the build.
func TestViewerAssets(t *testing.T) {
	_, vh := viewerPair(t, officeDocs(), time.Now)
	want := map[string]string{"guard.js": "text/javascript", "viewer.js": "text/javascript", "docx_parser_bg.wasm": "application/wasm"}
	nested, err := fs.ReadDir(viewerAssets, "assets")
	if err != nil || len(nested) == 0 {
		t.Fatalf("no nested assets: %v", err)
	}
	want["assets/"+nested[0].Name()] = "text/javascript"
	for name, ctype := range want {
		w := get(vh, "/a/"+name)
		if w.Code != http.StatusOK || !strings.HasPrefix(w.Header().Get("Content-Type"), ctype) ||
			w.Header().Get("Access-Control-Allow-Origin") != "*" || w.Body.Len() == 0 {
			t.Errorf("%s: %d %v", name, w.Code, w.Header())
		}
	}
	for _, name := range []string{"SHA256SUMS", "THIRD_PARTY_NOTICES.txt", "..%2fviewer.go", "missing.js"} {
		if get(vh, "/a/"+name).Code != http.StatusNotFound {
			t.Errorf("/a/%s was served", name)
		}
	}
}
