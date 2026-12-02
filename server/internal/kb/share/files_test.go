package share

import (
	"io"
	"net/http"
	"regexp"
	"strings"
	"testing"
	"time"

	"app.local/server/internal/kb"
)

const (
	fileID  = "2d9a3e3a-3c4d-4e5f-a0b1-23456789abcd"
	imageID = "3eab4f4b-4d5e-4f60-b1c2-3456789abcde"
)

// fileDocs is a public PDF document with an image in its Markdown.
func fileDocs() *fakeDocs {
	d := docs()
	d.public.Markdown = "![sơ đồ](/content-img/so-do.png) ![ngoài](https://evil.example/x.png)"
	d.public.File = &kb.FileInfo{ID: fileID, Name: "báo cáo \"q4\"\n.pdf", MIME: "application/pdf", Size: 3, PDFCheck: kb.PDFSafe}
	d.public.Text = "chữ trong tệp <b>"
	d.public.TextStatus = "complete"
	d.public.TextCut = true
	d.public.Images = map[string]string{"/content-img/so-do.png": imageID}
	g := d.public.Grant()
	d.files = map[string]fakeFile{
		fileID:  {info: *d.public.File, body: "pdf", grant: g},
		imageID: {info: kb.FileInfo{ID: imageID, Name: "so-do.png", MIME: "image/png", Size: 3}, body: "png", grant: g, use: kb.UseImage},
	}
	return d
}

var ticketHref = regexp.MustCompile(`href="(/[fp]/[A-Za-z0-9_-]+)"|src="(/i/[A-Za-z0-9_-]+)"`)

// hrefs returns the ticketed addresses of a page: download, PDF, image.
func hrefs(t *testing.T, body string) (download, pdf, image string) {
	t.Helper()
	for _, m := range ticketHref.FindAllStringSubmatch(body, -1) {
		switch {
		case strings.HasPrefix(m[1], "/f/"):
			download = m[1]
		case strings.HasPrefix(m[1], "/p/"):
			pdf = m[1]
		case m[2] != "":
			image = m[2]
		}
	}
	return download, pdf, image
}

func TestPageFiles(t *testing.T) {
	d := fileDocs()
	h := newSite(t, d, io.Discard)
	body := get(h, "/d/"+pubID).Body.String()
	download, pdf, image := hrefs(t, body)
	if download == "" || pdf == "" || image == "" {
		t.Fatalf("missing file links: %q %q %q", download, pdf, image)
	}
	if strings.Contains(body, "evil.example") || !strings.Contains(body, "chữ trong tệp &lt;b&gt;") ||
		!strings.Contains(body, "Chỉ đọc được một phần") {
		t.Fatal("an external image or unescaped text")
	}
	w := get(h, download)
	cd := w.Header().Get("Content-Disposition")
	if w.Code != http.StatusOK || w.Body.String() != "pdf" || !strings.HasPrefix(cd, "attachment") ||
		strings.ContainsAny(cd, "\n\r") || w.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("download: %d %q", w.Code, cd)
	}
	if !strings.Contains(w.Header().Get("Content-Security-Policy"), "sandbox") || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("download headers")
	}
	if w := get(h, pdf); w.Code != http.StatusOK || !strings.HasPrefix(w.Header().Get("Content-Disposition"), "inline") {
		t.Fatalf("pdf: %d", w.Code)
	}
	if w := get(h, image); w.Code != http.StatusOK || w.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("image: %d", w.Code)
	}
	// A ticket is for its use only, and tampering fails.
	if w := get(h, "/f/"+strings.TrimPrefix(image, "/i/")); w.Code != http.StatusNotFound {
		t.Fatalf("an image ticket as a download: %d", w.Code)
	}
	tampered := []byte(download)
	tampered[len(tampered)-5] ^= 1
	if get(h, string(tampered)).Code != http.StatusNotFound {
		t.Fatal("a tampered ticket opened")
	}
	// Revoked since the page: the next load fails at once.
	d.revoked = true
	if get(h, download).Code != http.StatusNotFound {
		t.Fatal("a revoked grant still downloads")
	}
}

// A PDF not checked safe gets no in-place link; tickets expire.
func TestTicketsExpireAndUnsafePDF(t *testing.T) {
	d := fileDocs()
	d.public.File.PDFCheck = kb.PDFActive
	h := newSite(t, d, io.Discard)
	if _, pdf, _ := hrefs(t, get(h, "/d/"+pubID).Body.String()); pdf != "" {
		t.Fatal("an unsafe PDF is linked to be shown")
	}
	tk := tickets{key: TicketKey([]byte("k")), now: time.Now}
	s, ok := tk.issue(d.public.Grant(), fileID, kb.UseDownload)
	if !ok {
		t.Fatal("issue")
	}
	later := tickets{key: tk.key, now: func() time.Time { return time.Now().Add(ticketTTL + time.Second) }}
	if _, _, err := later.open(s, kb.UseDownload); err != errTicketExpired {
		t.Fatalf("expired: %v", err)
	}
	if g, id, err := tk.open(s, kb.UseDownload); err != nil || g != d.public.Grant() || id != fileID {
		t.Fatalf("open: %+v %s %v", g, id, err)
	}
	other := tickets{key: TicketKey([]byte("other")), now: time.Now}
	if _, _, err := other.open(s, kb.UseDownload); err != errTicket {
		t.Fatal("a ticket opened with another key")
	}
	// A link grant round-trips its link, never a token.
	lg := kb.Grant{DocumentID: linkID, LinkID: fileID, Version: 3}
	ls, _ := tk.issue(lg, imageID, kb.UseImage)
	if g, _, err := tk.open(ls, kb.UseImage); err != nil || g != lg {
		t.Fatalf("link grant: %+v %v", g, err)
	}
}

// Old image addresses open only while a public document uses them.
func TestLegacyImages(t *testing.T) {
	h := newSite(t, docs(), io.Discard)
	if w := get(h, "/content-img/cong-khai.png"); w.Code != http.StatusOK || w.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("public image: %d", w.Code)
	}
	if w := get(h, "/content-img/rieng.png"); w.Code != http.StatusNotFound {
		t.Fatalf("private image: %d", w.Code)
	}
}
