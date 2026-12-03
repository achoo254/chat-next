// Command viewerattack serves the share site and the Office viewer, as the
// server runs them (package share), for the viewer's browser tests
// (internal/kb/share/viewer/test): fake shared documents, a hostile host, and
// an HTTP proxy that sends every host to them, so Chromium and WebKit reach
// kb.test, view.test and evil.test over TLS without any DNS. With -hostile,
// /a/viewer.js is the test's hostile script instead of the viewer: it runs
// with exactly the frame's sandbox, CSP and tickets.
//
// It prints one JSON line (the proxy and the pages to open) and serves until
// stdin closes. Test use only: never built into the server.
package main

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"time"

	"app.local/server/internal/kb"
	"app.local/server/internal/kb/share"
	"app.local/server/internal/ratelimit"
)

const (
	docxDoc   = "0b7e1c1e-1a2b-4c3d-8e9f-000000000001"
	xlsxDoc   = "0b7e1c1e-1a2b-4c3d-8e9f-000000000002"
	docxFile  = "2d9a3e3a-3c4d-4e5f-a0b1-000000000001"
	xlsxFile  = "2d9a3e3a-3c4d-4e5f-a0b1-000000000002"
	linkToken = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd"
)

// docs holds two public documents, a Word and an Excel file, and the same
// Word document by a secret link; revoke stops every grant.
type docs struct {
	mu      sync.Mutex
	revoked bool
	files   map[string]kb.FileInfo
	bodies  map[string][]byte
}

func (d *docs) doc(id, file string) kb.SharedDocument {
	f := d.files[file]
	return kb.SharedDocument{ID: id, Title: "Tài liệu " + f.Name, Lang: "vi", IsPublic: true, Version: 1,
		UpdatedAt: time.Date(2026, 12, 3, 0, 0, 0, 0, time.UTC), File: &f, Text: "chữ của tệp", TextStatus: "complete"}
}

func (d *docs) PublicDocument(_ context.Context, id string) (kb.SharedDocument, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	switch {
	case d.revoked:
	case id == docxDoc:
		return d.doc(docxDoc, docxFile), nil
	case id == xlsxDoc:
		return d.doc(xlsxDoc, xlsxFile), nil
	}
	return kb.SharedDocument{}, kb.ErrNotFound
}

func (d *docs) SharedByToken(_ context.Context, token string) (kb.SharedDocument, error) {
	return kb.SharedDocument{}, kb.ErrNotFound
}

func (d *docs) Sitemap(context.Context, int) ([]kb.SitemapEntry, error) { return nil, nil }

func (d *docs) OpenLegacyImage(context.Context, kb.Viewer, string) (kb.Download, error) {
	return kb.Download{}, kb.ErrNotFound
}

func (d *docs) OpenSharedFile(_ context.Context, g kb.Grant, id string, use kb.FileUse) (kb.Download, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	owner := map[string]string{docxFile: docxDoc, xlsxFile: xlsxDoc}[id]
	if d.revoked || owner == "" || g.DocumentID != owner || g.LinkID != "" || g.Version != 1 || use == kb.UseImage {
		return kb.Download{}, kb.ErrNotFound
	}
	return kb.Download{File: d.files[id], Body: io.NopCloser(bytes.NewReader(d.bodies[id]))}, nil
}

// record is one request a test host got.
type record struct {
	Host   string `json:"host"`
	Path   string `json:"path"`
	Cookie bool   `json:"cookie"`
	Origin string `json:"origin"`
	Refer  string `json:"referer"`
}

type recorder struct {
	mu   sync.Mutex
	list []record
}

func (r *recorder) add(req *http.Request) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.list = append(r.list, record{Host: req.Host, Path: req.URL.Path, Cookie: req.Header.Get("Cookie") != "",
		Origin: req.Header.Get("Origin"), Refer: req.Header.Get("Referer")})
}

func main() {
	hostile := flag.String("hostile", "", "path of a script served as /a/viewer.js")
	flag.Parse()
	d := &docs{files: map[string]kb.FileInfo{
		docxFile: {ID: docxFile, Name: "bao-cao.docx", MIME: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"},
		xlsxFile: {ID: xlsxFile, Name: "bang.xlsx", MIME: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"},
	}, bodies: map[string][]byte{docxFile: wordFile(), xlsxFile: excelFile()}}
	for id, b := range d.bodies {
		f := d.files[id]
		f.Size = int64(len(b))
		d.files[id] = f
	}
	cfg := share.Config{Origin: "https://kb.test", KB: d, Limiter: ratelimit.NewMemory(), ViewerOrigin: "https://view.test",
		TicketKey: share.TicketKey([]byte("viewer attack test secret, not a real one")), Logger: slog.New(slog.NewTextHandler(os.Stderr, nil))}
	site, err := share.New(cfg)
	if err != nil {
		fail(err)
	}
	viewer, err := share.NewViewer(cfg)
	if err != nil {
		fail(err)
	}
	var hostileJS []byte
	if *hostile != "" {
		if hostileJS, err = os.ReadFile(*hostile); err != nil {
			fail(err)
		}
	}
	rec := &recorder{}
	tlsSrv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = r.Host
		}
		if host != "ctl.test" {
			rec.add(r)
		}
		switch host {
		case "kb.test":
			site.ServeHTTP(w, r)
		case "view.test":
			if hostileJS != nil && r.URL.Path == "/a/viewer.js" {
				w.Header().Set("Content-Type", "text/javascript")
				w.Header().Set("Access-Control-Allow-Origin", "*")
				w.Header().Set("Cross-Origin-Resource-Policy", "cross-origin")
				_, _ = w.Write(hostileJS)
				return
			}
			viewer.ServeHTTP(w, r)
		case "ctl.test":
			control(w, r, d, rec)
		default:
			// evil.test and every other host: answer, so a leak is not
			// hidden by a failed connection.
			w.Header().Set("Access-Control-Allow-Origin", "*")
			_, _ = w.Write([]byte("evil"))
		}
	}))
	tlsSrv.StartTLS()
	target := tlsSrv.Listener.Addr().String()
	proxy := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect {
			// Plain http: record it as a leak and answer.
			rec.add(r)
			_, _ = w.Write([]byte("evil"))
			return
		}
		tunnel(w, target)
	})}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		fail(err)
	}
	go func() { _ = proxy.Serve(ln) }()
	out, _ := json.Marshal(map[string]string{
		"proxy": "http://" + ln.Addr().String(),
		"docx":  "https://kb.test/d/" + docxDoc,
		"xlsx":  "https://kb.test/d/" + xlsxDoc,
	})
	fmt.Println(string(out))
	_, _ = io.Copy(io.Discard, bufio.NewReader(os.Stdin))
}

// control serves ctl.test: /log (the requests seen, then cleared), /revoke
// and /restore.
func control(w http.ResponseWriter, r *http.Request, d *docs, rec *recorder) {
	switch r.URL.Path {
	case "/log":
		rec.mu.Lock()
		list := rec.list
		rec.list = nil
		rec.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Access-Control-Allow-Origin", "*")
		_ = json.NewEncoder(w).Encode(list)
	case "/revoke", "/restore":
		d.mu.Lock()
		d.revoked = r.URL.Path == "/revoke"
		d.mu.Unlock()
		_, _ = w.Write([]byte("ok"))
	default:
		http.NotFound(w, r)
	}
}

// tunnel joins a CONNECT request to the TLS listener.
func tunnel(w http.ResponseWriter, target string) {
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "no hijack", http.StatusInternalServerError)
		return
	}
	up, err := net.Dial("tcp", target)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	conn, buf, err := hj.Hijack()
	if err != nil {
		_ = up.Close()
		return
	}
	_, _ = conn.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n"))
	go func() {
		if n := buf.Reader.Buffered(); n > 0 {
			b, _ := buf.Reader.Peek(n)
			_, _ = up.Write(b)
		}
		_, _ = io.Copy(up, conn)
		_ = up.Close()
	}()
	go func() {
		_, _ = io.Copy(conn, up)
		_ = conn.Close()
	}()
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, err)
	os.Exit(1)
}

// pkg zips OOXML parts.
func pkg(parts ...[2]string) []byte {
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for _, p := range parts {
		f, err := w.Create(p[0])
		if err != nil {
			fail(err)
		}
		if _, err := io.WriteString(f, p[1]); err != nil {
			fail(err)
		}
	}
	if err := w.Close(); err != nil {
		fail(err)
	}
	return buf.Bytes()
}

const xmlHead = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`

func rels(target, kind string) string {
	return xmlHead + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/` +
		kind + `" Target="` + target + `"/></Relationships>`
}

// wordFile is a small Word file with Vietnamese text and a javascript: link.
func wordFile() []byte {
	return pkg(
		[2]string{"[Content_Types].xml", xmlHead + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`},
		[2]string{"_rels/.rels", rels("word/document.xml", "officeDocument")},
		[2]string{"word/_rels/document.xml.rels", xmlHead + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/></Relationships>`},
		[2]string{"word/document.xml", xmlHead + `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>` +
			`<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Báo cáo quý bốn</w:t></w:r></w:p>` +
			`<w:p><w:r><w:t xml:space="preserve">Tiếng Việt có dấu: ắ ằ ẳ ẵ ặ. </w:t></w:r><w:hyperlink r:id="rId9"><w:r><w:t>link</w:t></w:r></w:hyperlink></w:p>` +
			`<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`},
	)
}

// excelFile is a small workbook of inline strings and numbers.
func excelFile() []byte {
	var rows strings.Builder
	for i := 1; i <= 20; i++ {
		fmt.Fprintf(&rows, `<row r="%d"><c r="A%d" t="inlineStr"><is><t>Dòng %d</t></is></c><c r="B%d"><v>%d</v></c></row>`, i, i, i, i, i*100)
	}
	return pkg(
		[2]string{"[Content_Types].xml", xmlHead + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`},
		[2]string{"_rels/.rels", rels("xl/workbook.xml", "officeDocument")},
		[2]string{"xl/_rels/workbook.xml.rels", xmlHead + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`},
		[2]string{"xl/styles.xml", xmlHead + `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs></styleSheet>`},
		[2]string{"xl/workbook.xml", xmlHead + `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Trang 1" sheetId="1" r:id="rId1"/></sheets></workbook>`},
		[2]string{"xl/worksheets/sheet1.xml", xmlHead + `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` + rows.String() + `</sheetData></worksheet>`},
	)
}
