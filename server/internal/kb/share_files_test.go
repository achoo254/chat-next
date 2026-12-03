package kb

import (
	"bytes"
	"context"
	"io"
	"strings"
	"testing"
)

func readAll(t *testing.T, dl Download) []byte {
	t.Helper()
	defer func() { _ = dl.Body.Close() }()
	b, err := io.ReadAll(dl.Body)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// A shared document's file opens for its grant only: while it is public or
// its link opens, for the version shown, and only that version's file.
func TestOpenSharedFile(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me := Viewer{e.owner}
	pdf := pdfOf("<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [] /Count 0 >>")
	pub := e.mustUpload(me, "cong-khai.pdf", pdf)
	if _, err := e.svc.SetPublication(ctx, me, pub.Document.ID, true, false, ""); err != nil {
		t.Fatal(err)
	}
	d, err := e.svc.PublicDocument(ctx, pub.Document.ID)
	if err != nil || d.File == nil || d.File.ID != pub.File.ID || d.LinkID != "" {
		t.Fatalf("public: %+v %v", d, err)
	}
	g := d.Grant()
	for _, use := range []FileUse{UseDownload, UsePDF} {
		dl, err := e.svc.OpenSharedFile(ctx, g, pub.File.ID, use)
		if err != nil || string(readAll(t, dl)) != string(pdf) {
			t.Fatalf("use %d: %v", use, err)
		}
	}
	_, err = e.svc.OpenSharedFile(ctx, g, pub.File.ID, UseImage)
	isErr(t, err, ErrNotFound, "a document's file as an image")
	stale := g
	stale.Version++
	_, err = e.svc.OpenSharedFile(ctx, stale, pub.File.ID, UseDownload)
	isErr(t, err, ErrNotFound, "another version")

	// A file of another document, private, never opens with this grant.
	priv := e.mustUpload(me, "rieng.pdf", append(pdf, ' '))
	_, err = e.svc.OpenSharedFile(ctx, g, priv.File.ID, UseDownload)
	isErr(t, err, ErrNotFound, "a private document's file")

	// By link: opens while the link does; revoking stops it at once.
	token, _, err := e.svc.CreateShareLink(ctx, me, priv.Document.ID, Share7Days)
	if err != nil {
		t.Fatal(err)
	}
	byLink, err := e.svc.SharedByToken(ctx, token)
	if err != nil || byLink.LinkID == "" {
		t.Fatalf("by link: %+v %v", byLink, err)
	}
	if dl, err := e.svc.OpenSharedFile(ctx, byLink.Grant(), priv.File.ID, UseDownload); err != nil {
		t.Fatal(err)
	} else {
		_ = dl.Body.Close()
	}
	noLink := byLink.Grant()
	noLink.LinkID = ""
	_, err = e.svc.OpenSharedFile(ctx, noLink, priv.File.ID, UseDownload)
	isErr(t, err, ErrNotFound, "a link's file without the link")
	if _, err := e.svc.RevokeShareLink(ctx, me, priv.Document.ID, ""); err != nil {
		t.Fatal(err)
	}
	_, err = e.svc.OpenSharedFile(ctx, byLink.Grant(), priv.File.ID, UseDownload)
	isErr(t, err, ErrNotFound, "a revoked link's file")

	// Unpublishing stops the public grant.
	if _, err := e.svc.SetPublication(ctx, me, pub.Document.ID, false, false, ""); err != nil {
		t.Fatal(err)
	}
	_, err = e.svc.OpenSharedFile(ctx, g, pub.File.ID, UseDownload)
	isErr(t, err, ErrNotFound, "an unpublished document's file")

	// A PDF that runs a script downloads but is never shown in place.
	active := e.mustUpload(me, "script.pdf", pdfOf("<< /Type /Catalog /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>"))
	if _, err := e.svc.SetPublication(ctx, me, active.Document.ID, true, false, ""); err != nil {
		t.Fatal(err)
	}
	ad, err := e.svc.PublicDocument(ctx, active.Document.ID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = e.svc.OpenSharedFile(ctx, ad.Grant(), active.File.ID, UsePDF)
	isErr(t, err, ErrPDFBlocked, "a PDF with a script")
	if dl, err := e.svc.OpenSharedFile(ctx, ad.Grant(), active.File.ID, UseDownload); err != nil {
		t.Fatal(err)
	} else {
		_ = dl.Body.Close()
	}
}

// A shared article's images open through its grant; another document's
// image does not.
func TestSharedArticleImages(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	e := withFiles(t, f)
	f.to(StateLegacy, StateFrozen)
	public := e.importDoc(f.owner, "Công khai", "![sơ đồ](/content-img/so-do.png)", true)
	private := e.importDoc(f.owner, "Riêng", "![](/content-img/rieng.png)", false)
	img, err := e.importImage(f.owner, public, "/content-img/so-do.png", pngBytes)
	if err != nil {
		t.Fatal(err)
	}
	secret, err := e.importImage(f.owner, private, "/content-img/rieng.png", append(pngBytes, 's'))
	if err != nil {
		t.Fatal(err)
	}
	f.to(StateChatRead, StateChat)
	d, err := e.svc.PublicDocument(ctx, public)
	if err != nil || d.Images["/content-img/so-do.png"] != img.ID {
		t.Fatalf("images: %+v %v", d.Images, err)
	}
	if dl, err := e.svc.OpenSharedFile(ctx, d.Grant(), img.ID, UseImage); err != nil {
		t.Fatal(err)
	} else if string(readAll(t, dl)) != string(pngBytes) {
		t.Fatal("wrong image")
	}
	_, err = e.svc.OpenSharedFile(ctx, d.Grant(), secret.ID, UseImage)
	isErr(t, err, ErrNotFound, "another document's image")
}

// An operator takes down what outsiders were given, by its address, and
// never reaches a private document.
func TestTakeDown(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	pub := f.doc(f.owner, "Vi phạm", "x")
	if _, err := f.svc.SetPublication(ctx, me, pub.ID, true, true, ""); err != nil {
		t.Fatal(err)
	}
	token, _, err := f.svc.CreateShareLink(ctx, me, pub.ID, ShareNever)
	if err != nil {
		t.Fatal(err)
	}
	td, err := f.svc.TakeDown(ctx, f.operator, "https://kb.example/d/"+pub.ID+"#mot", "lừa đảo")
	if err != nil || td.DocumentID != pub.ID || td.OwnerID != f.owner || td.Title != "Vi phạm" || !td.WasPublic || td.LinksRevoked != 1 {
		t.Fatalf("take down: %+v %v", td, err)
	}
	_, err = f.svc.PublicDocument(ctx, pub.ID)
	isErr(t, err, ErrNotFound, "/d/ after a takedown")
	_, err = f.svc.SharedByToken(ctx, token)
	isErr(t, err, ErrNotFound, "a link after a takedown")
	if f.count(`SELECT count(*) FROM kb.takedowns WHERE document_id = $1 AND operator_id = $2 AND reason = 'lừa đảo'`, pub.ID, f.operator) != 1 {
		t.Fatal("the takedown was not recorded")
	}
	// Taken down again, or private: nothing is reached.
	_, err = f.svc.TakeDown(ctx, f.operator, "/d/"+pub.ID, "lại")
	isErr(t, err, ErrNotFound, "a document no longer shared")
	priv := f.doc(f.owner, "Riêng", "x")
	_, err = f.svc.TakeDown(ctx, f.operator, "/d/"+priv.ID, "tò mò")
	isErr(t, err, ErrNotFound, "a private document")

	// By a secret link: the link's document is taken down.
	linked := f.doc(f.owner, "Qua link", "x")
	token, _, err = f.svc.CreateShareLink(ctx, me, linked.ID, Share7Days)
	if err != nil {
		t.Fatal(err)
	}
	td, err = f.svc.TakeDown(ctx, f.operator, "https://kb.example/l/"+token, "spam")
	if err != nil || td.DocumentID != linked.ID || td.WasPublic || td.LinksRevoked != 1 {
		t.Fatalf("by link: %+v %v", td, err)
	}
	for _, bad := range []struct{ addr, reason string }{{"https://kb.example/", "x"}, {"/d/" + pub.ID, ""}} {
		_, err := f.svc.TakeDown(ctx, f.operator, bad.addr, bad.reason)
		isErr(t, err, ErrInvalid, bad.addr)
	}
}

// The viewer gets a shared Office file as it shows: no comment, deleted or
// hidden text; a file of another kind is not viewable.
func TestOpenSharedFileForViewer(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me := Viewer{e.owner}
	word := e.mustUpload(me, "an.docx", hiddenDOCX(t))
	if _, err := e.svc.SetPublication(ctx, me, word.Document.ID, true, false, ""); err != nil {
		t.Fatal(err)
	}
	d, err := e.svc.PublicDocument(ctx, word.Document.ID)
	if err != nil {
		t.Fatal(err)
	}
	dl, err := e.svc.OpenSharedFile(ctx, d.Grant(), word.File.ID, UseOfficeView)
	if err != nil {
		t.Fatal(err)
	}
	body := readAll(t, dl)
	if int64(len(body)) != dl.File.Size {
		t.Fatalf("size %d, sent %d", dl.File.Size, len(body))
	}
	text, _ := sanitized(t, KindDOCX, body)
	if !strings.Contains(text, "zvisibledoc") || strings.Contains(text, "zcommenttext") || strings.Contains(text, "zdeletedtext") {
		t.Fatalf("viewer text %q", text)
	}
	for _, b := range []string{"zcommenttext", "zdeletedtext", "zvanishtext", "zembeddedtext"} {
		if bytes.Contains(body, []byte(b)) {
			t.Errorf("the viewer's file holds %q", b)
		}
	}

	pdf := e.mustUpload(me, "a.pdf", pdfOf("<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [] /Count 0 >>"))
	if _, err := e.svc.SetPublication(ctx, me, pdf.Document.ID, true, false, ""); err != nil {
		t.Fatal(err)
	}
	pd, err := e.svc.PublicDocument(ctx, pdf.Document.ID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = e.svc.OpenSharedFile(ctx, pd.Grant(), pdf.File.ID, UseOfficeView)
	isErr(t, err, ErrNotViewable, "a PDF in the Office viewer")
}
