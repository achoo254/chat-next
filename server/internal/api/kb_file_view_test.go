package api_test

import (
	"archive/zip"
	"bytes"
	"net/http"
	"strings"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"connectrpc.com/connect"
	"google.golang.org/protobuf/encoding/protojson"
)

func minimalPDF(catalog string) []byte {
	return []byte("%PDF-1.7\n1 0 obj\n" + catalog + "\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n")
}

func minimalDocx(t *testing.T, text string) []byte {
	t.Helper()
	var b bytes.Buffer
	zw := zip.NewWriter(&b)
	for _, e := range [][2]string{{"[Content_Types].xml", "<Types/>"}, {"word/document.xml", "<w:document><w:t>" + text + "</w:t></w:document>"}} {
		w, err := zw.Create(e[0])
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(e[1])); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func uploaded(t *testing.T, resp *http.Response) *appv1.UploadKbFileResponse {
	t.Helper()
	body := readBody(t, resp)
	var up appv1.UploadKbFileResponse
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("upload: %d %s", resp.StatusCode, body)
	}
	if err := protojson.Unmarshal([]byte(body), &up); err != nil {
		t.Fatalf("upload %q: %v", body, err)
	}
	return &up
}

// Only a PDF checked safe gets a URL shown in place, and that URL opens
// inline; any other PDF is refused with its own code word, its download
// and text kept.
func TestKBInlinePDF(t *testing.T) {
	ke := newKBEnv(t, kbToChat...)
	ctx := t.Context()
	owner := ke.kbUser(t, "kbpdfowner")
	safe := minimalPDF("<< /Type /Catalog >>")
	active := minimalPDF("<< /Type /Catalog /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>")
	s, _ := ke.putFile(t, owner, &appv1.CreateKbUploadRequest{Name: "an-toan.pdf"}, safe)
	a, _ := ke.putFile(t, owner, &appv1.CreateKbUploadRequest{Name: "co-script.pdf"}, active)
	safeUp, activeUp := uploaded(t, s), uploaded(t, a)
	if safeUp.GetFile().GetPdfCheck() != "safe" || activeUp.GetDocument().GetFile().GetPdfCheck() != "active" {
		t.Fatalf("checks: %v / %v", safeUp.GetFile(), activeUp.GetDocument().GetFile())
	}

	view, err := owner.kb.GetKbFileUrl(ctx, connect.NewRequest(&appv1.GetKbFileUrlRequest{FileId: safeUp.GetFile().GetId(), Inline: true}))
	if err != nil {
		t.Fatal(err)
	}
	resp := ke.fetch(t, http.MethodGet, view.Msg.GetUrl(), nil, nil)
	if body := readBody(t, resp); resp.StatusCode != http.StatusOK || body != string(safe) ||
		!strings.HasPrefix(resp.Header.Get("Content-Disposition"), "inline;") || resp.Header.Get("Content-Type") != "application/pdf" ||
		!strings.Contains(resp.Header.Get("Content-Security-Policy"), "sandbox") {
		t.Fatalf("inline: %d %v", resp.StatusCode, resp.Header)
	}
	// The ordinary URL of the same file still downloads.
	down, err := owner.kb.GetKbFileUrl(ctx, connect.NewRequest(&appv1.GetKbFileUrlRequest{FileId: safeUp.GetFile().GetId()}))
	if err != nil {
		t.Fatal(err)
	}
	resp = ke.fetch(t, http.MethodGet, down.Msg.GetUrl(), nil, nil)
	if _ = readBody(t, resp); !strings.HasPrefix(resp.Header.Get("Content-Disposition"), "attachment") {
		t.Fatalf("download: %v", resp.Header)
	}

	_, err = owner.kb.GetKbFileUrl(ctx, connect.NewRequest(&appv1.GetKbFileUrlRequest{FileId: activeUp.GetFile().GetId(), Inline: true}))
	kbFails(t, err, connect.CodeFailedPrecondition, "kb_pdf_blocked", "a PDF with a script")
	if _, err := owner.kb.GetKbFileUrl(ctx, connect.NewRequest(&appv1.GetKbFileUrlRequest{FileId: activeUp.GetFile().GetId()})); err != nil {
		t.Fatalf("its download: %v", err)
	}
	text, err := owner.kb.GetKbFileText(ctx, connect.NewRequest(&appv1.GetKbFileTextRequest{FileId: activeUp.GetFile().GetId()}))
	if err != nil || text.Msg.GetState().GetState() != "queued" || text.Msg.GetText() != "" {
		t.Fatalf("text before extraction: %v %v", text, err)
	}
	stranger := ke.kbUser(t, "kbpdfstranger")
	_, err = stranger.kb.GetKbFileText(ctx, connect.NewRequest(&appv1.GetKbFileTextRequest{FileId: activeUp.GetFile().GetId()}))
	kbFails(t, err, connect.CodeNotFound, "kb_not_found", "someone else's private file text")
}

// The Office editor's save goes up as the next version of the document,
// made from the version it opened; a stale base is answered 409
// kb_conflict and stores nothing.
func TestKBOfficeVersionUpload(t *testing.T) {
	ke := newKBEnv(t, kbToChat...)
	ctx := t.Context()
	owner := ke.kbUser(t, "kbofficeowner")
	first, _ := ke.putFile(t, owner, &appv1.CreateKbUploadRequest{Name: "Kế hoạch.docx"}, minimalDocx(t, "một"))
	doc := uploaded(t, first).GetDocument()

	next, _ := ke.putFile(t, owner, &appv1.CreateKbUploadRequest{Name: "Kế hoạch.docx", DocumentId: doc.GetId(), BaseVersion: 1, OpId: "office-save-1"}, minimalDocx(t, "hai"))
	v2 := uploaded(t, next)
	if v2.GetDocument().GetVersion() != 2 || v2.GetDocument().GetId() != doc.GetId() || v2.GetFile().GetName() != "Kế hoạch.docx" {
		t.Fatalf("version 2: %v", v2)
	}
	stale, _ := ke.putFile(t, owner, &appv1.CreateKbUploadRequest{Name: "Kế hoạch.docx", DocumentId: doc.GetId(), BaseVersion: 1}, minimalDocx(t, "ba"))
	if stale.StatusCode != http.StatusConflict || kbHTTPCode(t, stale) != "kb_conflict" {
		t.Fatalf("stale base: %d", stale.StatusCode)
	}
	_, err := owner.kb.CreateKbUpload(ctx, connect.NewRequest(&appv1.CreateKbUploadRequest{Name: "Kế hoạch.docx", DocumentId: doc.GetId()}))
	kbFails(t, err, connect.CodeInvalidArgument, "kb_invalid", "a version without its base")
	versions, err := owner.kb.ListKbVersions(ctx, connect.NewRequest(&appv1.ListKbVersionsRequest{Id: doc.GetId()}))
	if err != nil || len(versions.Msg.GetVersions()) != 2 {
		t.Fatalf("versions: %v %v", versions, err)
	}
}
