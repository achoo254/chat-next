package kb

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"app.local/server/internal/media"
	"app.local/server/internal/ratelimit"
	"github.com/jackc/pgx/v5"
)

// The content decides, never the name alone; Office files that would
// unpack to too much, or whose parts share bytes, are refused.
func TestCheckContent(t *testing.T) {
	pdf := []byte("%PDF-1.7\n1 0 obj\n")
	ole := append([]byte{0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1}, make([]byte, 100)...)
	xlsx := zipOf(t, [2]string{"[Content_Types].xml", "<Types/>"}, [2]string{"xl/workbook.xml", "<workbook/>"})
	both := zipOf(t, [2]string{"[Content_Types].xml", "<Types/>"}, [2]string{"word/document.xml", "x"}, [2]string{"xl/workbook.xml", "y"})
	plainZip := zipOf(t, [2]string{"word/document.xml", "x"})
	ok := docx(t, "xin chào")
	cases := []struct {
		name string
		data []byte
		want FileKind
		err  error
	}{
		{"docx", ok, KindDOCX, nil},
		{"xlsx", xlsx, KindXLSX, nil},
		{"pdf", pdf, KindPDF, nil},
		{"markdown", []byte("# Tiêu đề\n\nnội dung\tcó tab\r\n"), KindMD, nil},
		{"pdf named docx", pdf, KindDOCX, ErrWrongContent},
		{"docx named xlsx", ok, KindXLSX, ErrWrongContent},
		{"docx named pdf", ok, KindPDF, ErrWrongContent},
		{"zip without content types", plainZip, KindDOCX, ErrWrongContent},
		{"two kinds in one package", both, KindDOCX, ErrWrongContent},
		{"password-protected office", ole, KindDOCX, ErrEncrypted},
		{"old office as markdown", ole, KindMD, ErrWrongContent},
		{"binary as markdown", []byte("abc\x00def"), KindMD, ErrWrongContent},
		{"latin-1 as markdown", []byte("caf\xe9"), KindMD, ErrWrongContent},
		{"empty", nil, KindMD, ErrWrongContent},
		{"zip bomb", zipBomb(t, 300<<20), KindDOCX, ErrUnsafeArchive},
		{"overlapping parts", overlapping(t, docx(t, strings.Repeat("a", 4000)), "word/copy.xml"), KindDOCX, ErrUnsafeArchive},
		{"truncated zip", ok[:len(ok)/2], KindDOCX, ErrWrongContent},
	}
	for _, c := range cases {
		err := checkContent(bytes.NewReader(c.data), int64(len(c.data)), c.want)
		if c.err == nil && err != nil || c.err != nil && !errors.Is(err, c.err) {
			t.Errorf("%s: got %v, want %v", c.name, err, c.err)
		}
	}
	// A UTF-8 character split across read chunks is still text.
	long := bytes.Repeat([]byte("ữ"), 40<<10)
	if err := checkContent(bytes.NewReader(long), int64(len(long)), KindMD); err != nil {
		t.Fatalf("long text: %v", err)
	}
}

func TestCleanFileName(t *testing.T) {
	for in, want := range map[string]string{
		`C:\Users\a\Báo cáo.docx`:         "Báo cáo.docx",
		"../../etc/passwd":                "passwd",
		"a\u202egpj.docx":                 "agpj.docx",
		"tab\there.pdf":                   "tabhere.pdf",
		"Cafe\u0301.md":                   "Café.md",
		strings.Repeat("x", 300) + ".pdf": strings.Repeat("x", 196) + ".pdf",
		"..":                              "",
	} {
		if got := cleanFileName(in); got != want {
			t.Errorf("%q: got %q, want %q", in, got, want)
		}
	}
	if kindOfName("Ghi chú.MARKDOWN") != KindMD || kindOfName("a.doc") != "" || kindOfName("pdf") != "" {
		t.Fatal("kind of name")
	}
}

func TestUploadAndDownload(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me := Viewer{e.owner}
	data := docx(t, "nội dung")
	sf := e.mustUpload(me, "Kế hoạch.docx", data)
	if sf.Document.Kind != "office" || sf.Document.Title != "Kế hoạch.docx" || sf.Document.IsPublic || sf.Document.Version != 1 {
		t.Fatalf("document: %+v", sf.Document)
	}
	if sf.File.SHA256 != hexSHA(data) || sf.File.Size != int64(len(data)) || sf.File.MIME != mimeOf[KindDOCX] || sf.File.DocumentID != sf.Document.ID {
		t.Fatalf("file: %+v", sf.File)
	}
	key := e.keyOf(sf.File.ID)
	if !strings.HasPrefix(key, "kb/") || !e.objectExists(key) {
		t.Fatalf("object %q", key)
	}
	if n := e.count(`SELECT count(*) FROM kb.files WHERE state = 'ready' AND upload_id IS NULL`); n != 1 {
		t.Fatalf("ready files: %d", n)
	}
	if e.tempLeft() != 0 {
		t.Fatal("a temporary file is left")
	}
	got, err := e.readFile(me, sf.File.ID)
	if err != nil || !bytes.Equal(got, data) {
		t.Fatalf("download: %v", err)
	}
	// The version holds the file, not text.
	v, err := e.svc.GetVersion(ctx, me, sf.Document.ID, 1)
	if err != nil || v.Markdown != "" || v.ContentHash != sf.File.SHA256 {
		t.Fatalf("version: %+v %v", v, err)
	}

	h := http.Header{}
	SetDownloadHeaders(h, sf.File)
	if h.Get("X-Content-Type-Options") != "nosniff" || h.Get("Content-Type") != mimeOf[KindDOCX] ||
		!strings.HasPrefix(h.Get("Content-Disposition"), "attachment; filename*=utf-8''K%E1%BA%BF") ||
		h.Get("Content-Length") != strconv.FormatInt(sf.File.Size, 10) || !strings.Contains(h.Get("Content-Security-Policy"), "sandbox") {
		t.Fatalf("headers: %v", h)
	}
	if d := contentDisposition(`a"b.pdf`); d != `attachment; filename="a\"b.pdf"` {
		t.Fatalf("quoted name: %s", d)
	}

	// Not stored: other kinds, wrong content, too large.
	_, err = e.upload(me, "anh.png", []byte("\x89PNG\r\n\x1a\n"))
	isErr(t, err, ErrUnsupportedType, "png")
	_, err = e.upload(me, "fake.pdf", data)
	isErr(t, err, ErrWrongContent, "docx named pdf")
	_, err = e.upload(me, "bomb.docx", zipBomb(t, 300<<20))
	isErr(t, err, ErrUnsafeArchive, "zip bomb")
	big := append([]byte("%PDF-1.7\n"), make([]byte, MaxFileBytes)...)
	_, err = e.upload(me, "big.pdf", big)
	isErr(t, err, ErrTooLarge, "too large")
	_, err = e.upload(Guest, "a.md", []byte("x"))
	isErr(t, err, ErrForbidden, "guest")
	if n := e.count(`SELECT count(*) FROM kb.files`); n != 1 || e.kbObjects() != 1 || e.tempLeft() != 0 {
		t.Fatalf("refused uploads left files=%d objects=%d temp=%d", n, e.kbObjects(), e.tempLeft())
	}
}

// The same bytes again are shown, not merged; asked to keep them, a
// second copy is stored.
func TestUploadDuplicate(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me := Viewer{e.owner}
	data := []byte("# Ghi chú\n")
	first := e.mustUpload(me, "a.md", data)
	_, err := e.upload(me, "b.md", data)
	var dup *DuplicateError
	if !errors.As(err, &dup) || !errors.Is(err, ErrDuplicate) || len(dup.Existing) != 1 || dup.Existing[0].ID != first.File.ID {
		t.Fatalf("duplicate: %v", err)
	}
	if e.count(`SELECT count(*) FROM kb.files`) != 1 || e.kbObjects() != 1 {
		t.Fatal("a refused duplicate was stored")
	}
	// Another user's same bytes are no duplicate of theirs.
	e.mustUpload(Viewer{e.other}, "a.md", data)
	second, err := e.svc.UploadFile(ctx, me, NewFile{Name: "b.md", Body: bytes.NewReader(data), KeepDuplicate: true}, "")
	if err != nil || second.File.ID == first.File.ID || e.keyOf(second.File.ID) == e.keyOf(first.File.ID) {
		t.Fatalf("kept duplicate: %+v %v", second, err)
	}

	// The same operation id answers again instead of a duplicate.
	data2 := []byte("other")
	r1, err := e.svc.UploadFile(ctx, me, NewFile{Name: "c.md", Body: bytes.NewReader(data2)}, "op-up")
	if err != nil {
		t.Fatal(err)
	}
	r2, err := e.svc.UploadFile(ctx, me, NewFile{Name: "c.md", Body: bytes.NewReader(data2)}, "op-up")
	if err != nil || r2.File.ID != r1.File.ID {
		t.Fatalf("replay: %+v %v", r2, err)
	}
	_, err = e.svc.UploadFile(ctx, me, NewFile{Name: "d.md", Body: bytes.NewReader(data2)}, "op-up")
	isErr(t, err, ErrOpReused, "op id reused")
	if n := e.count(`SELECT count(*) FROM kb.files WHERE owner_id = $1`, e.owner); n != 3 || e.count(`SELECT count(*) FROM kb.files WHERE state = 'pending'`) != 0 {
		t.Fatalf("files after replays: %d", n)
	}
	if e.tempLeft() != 0 {
		t.Fatal("a temporary file is left")
	}
}

// A disk under the media floor refuses uploads before anything is stored.
func TestUploadDiskAlmostFull(t *testing.T) {
	e := openFiles(t)
	if err := e.svc.EnableFiles(FilesConfig{Objects: e.fs, TempDir: e.temp, MinFreeBytes: 1 << 62}); err != nil {
		t.Fatal(err)
	}
	_, err := e.upload(Viewer{e.owner}, "a.md", []byte("x"))
	isErr(t, err, ErrStorageFull, "disk full")
	if e.count(`SELECT count(*) FROM kb.files`) != 0 || e.kbObjects() != 0 || e.tempLeft() != 0 {
		t.Fatal("something was stored")
	}
	// The floor is the chat's media rule: remote storage has none.
	if _, low, err := media.FreeSpaceLow(e.fs, 1<<62, 0); err != nil || !low {
		t.Fatalf("media floor: %v %v", low, err)
	}
}

// A body cut short stores nothing; a write that fails once the pending row
// exists discards it at once; a crash there leaves a pending row that the
// daily purge removes with its upload.
func TestUploadCutShort(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me := Viewer{e.owner}
	data := docx(t, strings.Repeat("dữ liệu ", 1000))

	_, err := e.svc.UploadFile(ctx, me, NewFile{Name: "a.docx", Body: &cutReader{data: data, n: len(data) / 2}}, "")
	if !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("cut body: %v", err)
	}
	if e.count(`SELECT count(*) FROM kb.files`) != 0 || e.kbObjects() != 0 || e.tempLeft() != 0 {
		t.Fatal("a cut body left something")
	}

	e.objects.failParts.Store(true)
	_, err = e.upload(me, "a.docx", data)
	isErr(t, err, errStorage, "storage down")
	e.objects.failParts.Store(false)
	if e.count(`SELECT count(*) FROM kb.files`) != 0 || e.count(`SELECT count(*) FROM kb_object_trash`) != 0 || e.kbObjects() != 0 {
		t.Fatal("a failed write left a pending file")
	}

	// A crash between the pending row and the object: the row and the
	// upload stay, nothing reads them, and the purge removes both.
	key := "kb/" + newUUID()
	uploadID, err := e.fs.CreateMultipart(ctx, key)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.fs.UploadPart(ctx, key, uploadID, 1, bytes.NewReader(data[:100]), 100); err != nil {
		t.Fatal(err)
	}
	e.exec(`INSERT INTO kb.files (id, tenant_id, owner_id, object_key, sha256, original_name, mime, size, upload_id, created_at)
		VALUES ($1, $2, $3, $4, $5, 'a.docx', 'x', 100, $6, $7)`, newUUID(), tenant, e.owner, key, hexSHA(data), uploadID, e.clock)
	if res, err := e.svc.PurgeExpired(ctx); err != nil || res.PendingFiles != 0 {
		t.Fatalf("a fresh pending file is kept: %+v %v", res, err)
	}
	e.clock = e.clock.Add(pendingGrace + time.Minute)
	res, err := e.svc.PurgeExpired(ctx)
	if err != nil || res.PendingFiles != 1 || res.Objects != 1 {
		t.Fatalf("purge of a stale pending file: %+v %v", res, err)
	}
	if err := e.fs.AbortMultipart(ctx, key, uploadID); !errors.Is(err, media.ErrNotFound) {
		t.Fatalf("the upload is still there: %v", err)
	}
	if e.count(`SELECT count(*) FROM kb.files`) != 0 || e.count(`SELECT count(*) FROM kb_object_trash`) != 0 {
		t.Fatal("pending row or queue left")
	}
}

// Who downloads what: the file follows its document.
func TestDownloadPermissions(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me := Viewer{e.owner}
	private := e.mustUpload(me, "private.md", []byte("riêng"))
	public := e.mustUpload(me, "public.md", []byte("chung"))
	e.publish(public.Document.ID)
	trashedFile := e.mustUpload(me, "trashed.md", []byte("rác"))
	e.publish(trashedFile.Document.ID)
	if _, err := e.svc.TrashDocument(ctx, me, trashedFile.Document.ID, ""); err != nil {
		t.Fatal(err)
	}
	// An earlier version's file of a public document stays with the owner.
	old := e.mustUpload(me, "old.md", []byte("bản cũ"))
	e.publish(old.Document.ID)
	e.exec(`INSERT INTO kb.versions (id, document_id, version, markdown, author_id, via, content_hash) VALUES ($1, $2, 2, 'v2', $3, 'editor', $4)`,
		newUUID(), old.Document.ID, e.owner, contentHash("v2"))
	ofGone := e.mustUpload(Viewer{e.gone}, "gone.md", []byte("đã xoá"))
	e.publish(ofGone.Document.ID)
	e.deleteAccount(e.gone)

	viewers := map[string]Viewer{"owner": me, "other": {e.other}, "operator": {e.operator}, "guest": Guest, "deleted account": {e.gone}}
	files := map[string]string{"private": private.File.ID, "public": public.File.ID, "trashed": trashedFile.File.ID,
		"old version": old.File.ID, "of deleted account": ofGone.File.ID, "unknown": newUUID(), "not a uuid": "x"}
	want := map[string]map[string]error{
		"owner":           {"private": nil, "public": nil, "trashed": ErrNotFound, "old version": nil, "of deleted account": ErrNotFound},
		"other":           {"private": ErrNotFound, "public": nil, "trashed": ErrNotFound, "old version": ErrNotFound, "of deleted account": ErrNotFound},
		"operator":        {"private": ErrNotFound, "public": nil, "trashed": ErrNotFound, "old version": ErrNotFound, "of deleted account": ErrNotFound},
		"guest":           {"private": ErrNotFound, "public": nil, "trashed": ErrNotFound, "old version": ErrNotFound, "of deleted account": ErrNotFound},
		"deleted account": {"private": ErrForbidden, "public": ErrForbidden, "trashed": ErrForbidden, "old version": ErrForbidden, "of deleted account": ErrForbidden},
	}
	for vn, v := range viewers {
		for fn, id := range files {
			w, ok := want[vn][fn]
			if !ok {
				// An id that names no file is not found, for anyone.
				w = ErrNotFound
				if vn == "deleted account" && fn == "unknown" {
					w = ErrForbidden
				}
			}
			_, err := e.readFile(v, id)
			if w == nil && err != nil || w != nil && !errors.Is(err, w) {
				t.Errorf("%s downloads %s: got %v, want %v", vn, fn, err, w)
			}
		}
	}
	// Under a hold only the owner reads, and only their own.
	e.hold(true)
	if _, err := e.readFile(Viewer{e.other}, public.File.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("other under hold: %v", err)
	}
	if _, err := e.readFile(Guest, public.File.ID); !errors.Is(err, ErrClosed) {
		t.Fatalf("guest under hold: %v", err)
	}
	if _, err := e.readFile(me, private.File.ID); err != nil {
		t.Fatalf("owner under hold: %v", err)
	}
}

// A closed switch refuses uploads before reading them, and stores nothing.
func TestUploadFollowsSwitch(t *testing.T) {
	f := newFixture(t)
	e := withFiles(t, f)
	f.to(StateLegacy, StateFrozen)
	_, err := e.upload(Viewer{f.owner}, "a.md", []byte("x"))
	isErr(t, err, ErrClosed, "frozen")
	f.to(StateChatRead, StateChat)
	f.hold(true)
	_, err = e.upload(Viewer{f.owner}, "a.md", []byte("x"))
	isErr(t, err, ErrClosed, "hold")
	if f.count(`SELECT count(*) FROM kb.files`) != 0 || e.kbObjects() != 0 || e.tempLeft() != 0 {
		t.Fatal("a refused upload left something")
	}
	// Without storage, every file call says so.
	plain := f.service()
	_, err = plain.UploadFile(context.Background(), Viewer{f.owner}, NewFile{Name: "a.md", Body: strings.NewReader("x")}, "")
	isErr(t, err, ErrFilesOff, "no storage")
}

// Purging deletes the files' objects through the removal lock: while a
// backup holds it the objects wait in the queue, then go.
func TestPurgeDeletesObjectsAfterBackup(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	me := Viewer{e.owner}
	sf := e.mustUpload(me, "a.md", []byte("xoá tôi"))
	kept := e.mustUpload(me, "b.md", []byte("giữ tôi"))
	key := e.keyOf(sf.File.ID)
	if _, err := e.svc.TrashDocument(ctx, me, sf.Document.ID, ""); err != nil {
		t.Fatal(err)
	}

	backup, err := pgx.Connect(ctx, e.url)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = backup.Close(ctx) }()
	if _, err := backup.Exec(ctx, `SELECT pg_advisory_lock(hashtextextended('media:object-removal', 0))`); err != nil {
		t.Fatal(err)
	}
	if err := e.svc.PurgeFromTrash(ctx, me, sf.Document.ID, ""); err != nil {
		t.Fatal(err)
	}
	if e.count(`SELECT count(*) FROM kb.files WHERE id = $1`, sf.File.ID) != 0 {
		t.Fatal("the file row stays after the purge")
	}
	if !e.objectExists(key) || e.count(`SELECT count(*) FROM kb_object_trash WHERE object_key = $1`, key) != 1 {
		t.Fatal("the object went while a backup held the lock")
	}
	if n, err := e.svc.CollectObjects(ctx); err != nil || n != 0 || !e.objectExists(key) {
		t.Fatalf("collect during backup: %d %v", n, err)
	}
	if _, err := backup.Exec(ctx, `SELECT pg_advisory_unlock(hashtextextended('media:object-removal', 0))`); err != nil {
		t.Fatal(err)
	}
	if n, err := e.svc.CollectObjects(ctx); err != nil || n != 1 || e.objectExists(key) {
		t.Fatalf("collect after backup: %d %v", n, err)
	}
	if e.count(`SELECT count(*) FROM kb_object_trash`) != 0 || !e.objectExists(e.keyOf(kept.File.ID)) {
		t.Fatal("queue left, or another file's object went")
	}

	// The daily purge does the same for a document 30 days in the trash.
	if _, err := e.svc.TrashDocument(ctx, me, kept.Document.ID, ""); err != nil {
		t.Fatal(err)
	}
	keptKey := e.keyOf(kept.File.ID)
	e.clock = e.clock.Add(31 * day)
	res, err := e.svc.PurgeExpired(ctx)
	if err != nil || res.Documents != 1 || res.Objects != 1 || e.objectExists(keptKey) {
		t.Fatalf("daily purge: %+v %v", res, err)
	}
}

// A queued key that a file uses again (a restore of schema kb alone) is
// dropped from the queue with its object kept.
func TestCollectKeepsObjectInUse(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	sf := e.mustUpload(Viewer{e.owner}, "a.md", []byte("x"))
	key := e.keyOf(sf.File.ID)
	e.exec(`INSERT INTO kb_object_trash (object_key, tenant_id) VALUES ($1, $2)`, key, tenant)
	if n, err := e.svc.CollectObjects(ctx); err != nil || n != 0 {
		t.Fatalf("collect: %d %v", n, err)
	}
	if !e.objectExists(key) || e.count(`SELECT count(*) FROM kb_object_trash`) != 0 {
		t.Fatal("an object in use went, or stayed queued")
	}
}

type allowAll struct{}

func (allowAll) Allow(ratelimit.Rule, string) bool { return true }

// newMedia is the chat's media service on the fixture's storage.
func (e *fileEnv) newMedia() *media.Service {
	e.t.Helper()
	m, err := media.New(media.Config{TenantID: tenant, PublicOrigin: "https://media.test", UploadMaxBytes: 1 << 30,
		UserQuotaBytes: 1 << 30, SessionKey: []byte("0123456789abcdef0123456789abcdef")}, e.st.Pool(), e.fs, allowAll{}, quiet())
	if err != nil {
		e.t.Fatal(err)
	}
	return m
}

// The chat's collection of unreferenced files never touches kb/ objects.
func TestChatCollectFilesKeepsKnowledgeBaseObjects(t *testing.T) {
	ctx := context.Background()
	e := openFiles(t)
	sf := e.mustUpload(Viewer{e.owner}, "a.md", []byte("giữ"))
	chatKey := e.chatFile(e.owner, "old.pdf", []byte("%PDF-1.4 chat"))
	e.exec(`UPDATE files SET created_at = now() - interval '3 days'`)
	n, err := e.newMedia().CollectFiles(ctx)
	if err != nil || n != 1 || e.objectExists(chatKey) {
		t.Fatalf("collect: %d %v", n, err)
	}
	got, err := e.readFile(Viewer{e.owner}, sf.File.ID)
	if err != nil || string(got) != "giữ" || !e.objectExists(e.keyOf(sf.File.ID)) {
		t.Fatalf("knowledge base file after collect: %v", err)
	}
}
