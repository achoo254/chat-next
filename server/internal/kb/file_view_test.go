package kb

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"
)

// A PDF is checked when stored; only one checked safe is shown in the
// browser, by its owner or by anyone who may read it. A PDF stored before
// the check is checked when first asked for, and the verdict kept.
func TestViewablePDF(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me, other := Viewer{e.owner}, Viewer{e.other}
	safe := e.mustUpload(me, "an-toan.pdf", pdfOf("<< /Type /Catalog >>"))
	active := e.mustUpload(me, "co-script.pdf", pdfOf("<< /Type /Catalog /OpenAction << /S /JavaScript /JS (x) >> >>"))
	if safe.File.PDFCheck != PDFSafe || active.File.PDFCheck != PDFActive {
		t.Fatalf("stored checks: %q %q", safe.File.PDFCheck, active.File.PDFCheck)
	}
	doc, err := e.svc.GetDocument(ctx, me, safe.Document.ID)
	if err != nil || doc.File == nil || doc.File.PDFCheck != PDFSafe {
		t.Fatalf("document file: %+v %v", doc.File, err)
	}
	if f, err := e.svc.ViewablePDF(ctx, me, safe.File.ID); err != nil || f.ID != safe.File.ID {
		t.Fatalf("safe: %v", err)
	}
	_, err = e.svc.ViewablePDF(ctx, me, active.File.ID)
	isErr(t, err, ErrPDFBlocked, "active")
	_, err = e.svc.ViewablePDF(ctx, other, safe.File.ID)
	isErr(t, err, ErrNotFound, "private to someone else")
	word := e.mustUpload(me, "a.docx", docx(t, "x"))
	_, err = e.svc.ViewablePDF(ctx, me, word.File.ID)
	isErr(t, err, ErrInvalid, "not a PDF")

	// Stored before the check: checked on demand, then kept.
	e.exec(`UPDATE kb.files SET pdf_check = NULL`)
	if _, err := e.svc.ViewablePDF(ctx, me, safe.File.ID); err != nil {
		t.Fatalf("unchecked safe: %v", err)
	}
	_, err = e.svc.ViewablePDF(ctx, me, active.File.ID)
	isErr(t, err, ErrPDFBlocked, "unchecked active")
	if n := e.count(`SELECT count(*) FROM kb.files WHERE pdf_check IS NOT NULL`); n != 2 {
		t.Fatalf("kept verdicts: %d", n)
	}

	// Opening to show reads the verdict again: one that changed stops it.
	dl, err := e.svc.OpenViewablePDF(ctx, me, safe.File.ID)
	if err != nil {
		t.Fatalf("open to show: %v", err)
	}
	_ = dl.Body.Close()
	e.exec(`UPDATE kb.files SET pdf_check = 'unknown' WHERE id = $1`, safe.File.ID)
	_, err = e.svc.OpenViewablePDF(ctx, me, safe.File.ID)
	isErr(t, err, ErrPDFBlocked, "verdict changed since signing")
	_, err = e.svc.OpenViewablePDF(ctx, me, word.File.ID)
	isErr(t, err, ErrPDFBlocked, "not a PDF")
	_, err = e.svc.OpenViewablePDF(ctx, other, active.File.ID)
	isErr(t, err, ErrNotFound, "someone else's")

	h := http.Header{}
	SetInlinePDFHeaders(h, safe.File)
	if !strings.HasPrefix(h.Get("Content-Disposition"), "inline;") || h.Get("Content-Type") != "application/pdf" ||
		!strings.Contains(h.Get("Content-Security-Policy"), "sandbox") || h.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("inline headers: %v", h)
	}
}

// The extracted text is read under the file's own rule, and only once its
// extraction is done.
func TestFileText(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me, other := Viewer{e.owner}, Viewer{e.other}
	sf := e.mustUpload(me, "bao-cao.pdf", pdfOf("<< /Type /Catalog >>"))
	ft, err := e.svc.FileText(ctx, me, sf.File.ID)
	if err != nil || ft.Text != "" || ft.Extraction == nil || ft.Extraction.State != "queued" {
		t.Fatalf("queued: %+v %v", ft, err)
	}
	e.exec(`UPDATE kb.extractions SET state = 'done', status = 'complete', text = 'Doanh thu quý ba' WHERE file_id = $1`, sf.File.ID)
	ft, err = e.svc.FileText(ctx, me, sf.File.ID)
	if err != nil || ft.Text != "Doanh thu quý ba" || ft.Extraction.Status != ExtractComplete {
		t.Fatalf("done: %+v %v", ft, err)
	}
	_, err = e.svc.FileText(ctx, other, sf.File.ID)
	isErr(t, err, ErrNotFound, "someone else's private file")
	e.publish(sf.Document.ID)
	if ft, err := e.svc.FileText(ctx, other, sf.File.ID); err != nil || ft.Text != "Doanh thu quý ba" {
		t.Fatalf("public: %+v %v", ft, err)
	}
	_, err = e.svc.FileText(ctx, me, "not-a-uuid")
	isErr(t, err, ErrNotFound, "malformed id")
}

// The Office editor's save is the next version of the document, made from
// the version it opened: never over a newer one, never of another kind,
// and only by the owner. The same bytes again store nothing.
func TestUploadVersion(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me, other := Viewer{e.owner}, Viewer{e.other}
	sf := e.mustUpload(me, "Kế hoạch.docx", docx(t, "bản đầu"))
	send := func(v Viewer, base int, data []byte, op string) (StoredFile, error) {
		return e.svc.UploadVersion(ctx, v, FileVersion{DocumentID: sf.Document.ID, BaseVersion: base, Body: bytes.NewReader(data)}, op)
	}
	second := docx(t, "bản hai")
	got, err := send(me, 1, second, "op-v2")
	if err != nil || got.Document.Version != 2 || got.File.Name != "Kế hoạch.docx" || got.File.SHA256 != hexSHA(second) || got.Document.File == nil ||
		got.Document.File.ID != got.File.ID {
		t.Fatalf("version 2: %+v %v", got, err)
	}
	// The same operation again answers the same, storing nothing more.
	again, err := send(me, 1, second, "op-v2")
	if err != nil || again.File.ID != got.File.ID {
		t.Fatalf("replay: %+v %v", again, err)
	}
	if n := e.count(`SELECT count(*) FROM kb.files WHERE document_id = $1`, sf.Document.ID); n != 2 {
		t.Fatalf("files of the document: %d", n)
	}
	// Made from version 1 while 2 exists: a conflict, nothing stored.
	_, err = send(me, 1, docx(t, "bản cũ"), "op-stale")
	var conflict *ConflictError
	if !errors.As(err, &conflict) || conflict.Current != 2 {
		t.Fatalf("stale base: %v", err)
	}
	// The bytes already stored: the document as it is.
	same, err := send(me, 2, second, "op-same")
	if err != nil || same.Document.Version != 2 {
		t.Fatalf("same bytes: %+v %v", same, err)
	}
	_, err = send(me, 2, pdfOf("<< /Type /Catalog >>"), "")
	isErr(t, err, ErrWrongContent, "another kind")
	_, err = send(other, 2, docx(t, "của người khác"), "")
	isErr(t, err, ErrNotFound, "someone else's document")
	_, err = send(me, 0, second, "")
	isErr(t, err, ErrInvalid, "no base version")
	if n := e.count(`SELECT count(*) FROM kb.files`); n != 2 || e.tempLeft() != 0 {
		t.Fatalf("refused versions left files=%d temp=%d", n, e.tempLeft())
	}
	// A text document gets no file version.
	note := e.doc(e.owner, "Ghi chú", "chữ")
	_, err = e.svc.UploadVersion(ctx, me, FileVersion{DocumentID: note.ID, BaseVersion: 1, Body: bytes.NewReader(second)}, "")
	isErr(t, err, ErrInvalid, "text document")
}
