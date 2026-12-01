package kb

import (
	"bytes"
	"context"
	"testing"
)

var pngBytes = []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR fake image")

// importDoc writes an imported document of owner in state frozen, as the
// import does (it has no service call yet).
func (e *fileEnv) importDoc(owner int64, title, markdown string, public bool) string {
	id := newUUID()
	e.exec(`INSERT INTO kb.documents (id, tenant_id, owner_id, scope, title, kind, lang, is_public) VALUES ($1, $2, $3, 'personal', $4, 'note', 'vi', $5)`,
		id, tenant, owner, title, public)
	e.exec(`INSERT INTO kb.versions (id, document_id, version, markdown, author_id, via, content_hash) VALUES ($1, $2, 1, $3, $4, 'import', $5)`,
		newUUID(), id, markdown, owner, contentHash(markdown))
	return id
}

func (e *fileEnv) importImage(owner int64, doc, path string, data []byte) (FileInfo, error) {
	return e.svc.ImportArticleImage(context.Background(), ArticleImage{OwnerID: owner, DocumentID: doc, LegacyPath: path, Name: "x.png", Body: bytes.NewReader(data)})
}

func TestArticleImages(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	e := withFiles(t, f)
	f.to(StateLegacy, StateFrozen)
	markdown := "# Bài\n\n![sơ đồ](/content-img/so-do.png \"Sơ đồ\")\n<img src=\"/content-img/so-do.png\">\n[ngoài](/content-img/khac.png)"
	public := e.importDoc(f.owner, "Công khai", markdown, true)
	private := e.importDoc(f.owner, "Riêng", "![](/content-img/rieng.png)", false)
	img, err := e.importImage(f.owner, public, "/content-img/so-do.png", pngBytes)
	if err != nil || img.MIME != "image/png" || img.DocumentID != public {
		t.Fatalf("import image: %+v %v", img, err)
	}
	secret, err := e.importImage(f.owner, private, "/content-img/rieng.png", append(pngBytes, 's'))
	if err != nil {
		t.Fatal(err)
	}
	// Again with the same image: the stored file; another image: refused.
	if again, err := e.importImage(f.owner, public, "/content-img/so-do.png", pngBytes); err != nil || again.ID != img.ID {
		t.Fatalf("import again: %+v %v", again, err)
	}
	_, err = e.importImage(f.owner, public, "/content-img/so-do.png", append(pngBytes, 'x'))
	isErr(t, err, ErrInvalid, "another image for a mapped address")
	_, err = e.importImage(f.owner, public, "/content-img/a.svg", []byte("<svg onload=alert(1)>"))
	isErr(t, err, ErrUnsupportedType, "svg")
	_, err = e.importImage(f.owner, public, "https://evil.example/x.png", pngBytes)
	isErr(t, err, ErrInvalid, "not a path")
	_, err = e.importImage(f.other, public, "/content-img/b.png", pngBytes)
	isErr(t, err, ErrNotFound, "someone else's document")
	if n := e.count(`SELECT count(*) FROM kb.files`); n != 2 || e.kbObjects() != 2 || e.tempLeft() != 0 {
		t.Fatalf("files %d objects %d", n, e.kbObjects())
	}
	f.to(StateChatRead, StateChat)
	_, err = e.importImage(f.owner, public, "/content-img/c.png", pngBytes)
	isErr(t, err, ErrClosed, "import after the move")

	// Shown with the file's address; the stored Markdown is unchanged.
	urls, err := e.svc.ArticleImages(ctx, Guest, public)
	if err != nil || len(urls) != 1 || urls["/content-img/so-do.png"] != img.ID {
		t.Fatalf("images: %v %v", urls, err)
	}
	shown := RewriteImagePaths(markdown, map[string]string{"/content-img/so-do.png": "/kb/files/" + img.ID})
	want := "# Bài\n\n![sơ đồ](/kb/files/" + img.ID + " \"Sơ đồ\")\n<img src=\"/kb/files/" + img.ID + "\">\n[ngoài](/content-img/khac.png)"
	if shown != want {
		t.Fatalf("rewritten:\n%s\nwant:\n%s", shown, want)
	}
	stored, err := e.svc.GetDocument(ctx, Viewer{f.owner}, public)
	if err != nil || stored.Markdown != markdown {
		t.Fatalf("stored markdown changed: %v", err)
	}
	_, err = e.svc.ArticleImages(ctx, Guest, private)
	isErr(t, err, ErrNotFound, "images of a private document")

	// The old address opens only through a document the viewer reads.
	for _, c := range []struct {
		who  Viewer
		path string
		ok   bool
	}{
		{Guest, "/content-img/so-do.png", true},
		{Viewer{f.other}, "/content-img/so-do.png", true},
		{Viewer{f.owner}, "/content-img/rieng.png", true},
		{Viewer{f.other}, "/content-img/rieng.png", false},
		{Viewer{f.operator}, "/content-img/rieng.png", false},
		{Guest, "/content-img/rieng.png", false},
		{Guest, "/content-img/khac.png", false},
	} {
		d, err := e.svc.OpenLegacyImage(ctx, c.who, c.path)
		if c.ok != (err == nil) {
			t.Errorf("%d opens %s: %v", c.who.UserID, c.path, err)
		}
		if err == nil {
			_ = d.Body.Close()
		}
	}
	// By file id, the same rule.
	if _, err := e.readFile(Guest, img.ID); err != nil {
		t.Fatalf("guest reads a public article's image: %v", err)
	}
	if _, err := e.readFile(Guest, secret.ID); err == nil {
		t.Fatal("guest reads a private article's image")
	}

	// Purging the document deletes its images with their objects.
	key := e.keyOf(img.ID)
	if _, err := e.svc.TrashDocument(ctx, Viewer{f.owner}, public, ""); err != nil {
		t.Fatal(err)
	}
	if err := e.svc.PurgeFromTrash(ctx, Viewer{f.owner}, public, ""); err != nil {
		t.Fatal(err)
	}
	if e.objectExists(key) || e.count(`SELECT count(*) FROM kb.article_images WHERE document_id = $1`, public) != 0 {
		t.Fatal("the image outlived its document")
	}
}
