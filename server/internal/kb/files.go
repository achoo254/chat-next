package kb

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"

	"app.local/server/internal/media"
	"github.com/jackc/pgx/v5"
)

// NewFile is a file a user uploads: it becomes a private document of kind
// office whose version 1 is the file.
type NewFile struct {
	// Name is the name as sent; its extension names the kind (.docx,
	// .xlsx, .pptx, .pdf, .md), which the content must match.
	Name string
	Body io.Reader
	// Lang is vi (default) or en.
	Lang string
	// Scope defaults to personal.
	Scope Scope
	// CollectionID is a collection of the uploader, or empty.
	CollectionID string
	// KeepDuplicate stores the file although the uploader already has the
	// same bytes (the answer to a DuplicateError).
	KeepDuplicate bool
	// HiddenFromAI is chosen before the upload: the document is hidden from
	// AI from the moment it exists, so nothing of it ever reaches AI.
	HiddenFromAI bool
}

// StoredFile is the document a stored file made, and the file.
type StoredFile struct {
	Document Document `json:"document"`
	File     FileInfo `json:"file"`
}

// fileDocument is what the document of a stored file is made of.
type fileDocument struct {
	Lang         string `json:"lang"`
	Scope        Scope  `json:"scope"`
	CollectionID string `json:"collection_id"`
	HiddenFromAI bool   `json:"hidden_from_ai,omitempty"`
}

func (in *fileDocument) check() error {
	if in.Lang == "" {
		in.Lang = "vi"
	}
	if in.Lang != "vi" && in.Lang != "en" {
		return invalid("lang must be vi or en")
	}
	if in.Scope == "" {
		in.Scope = ScopePersonal
	}
	if !in.Scope.valid() {
		return invalid("scope must be personal or library")
	}
	return nil
}

// UploadFile stores a file of v as a new private document. The kind comes
// from the name and must match the content; Office files are checked
// against zip bombs. When v already stores the same bytes and KeepDuplicate
// is false it returns a DuplicateError and stores nothing.
func (s *Service) UploadFile(ctx context.Context, v Viewer, in NewFile, opID string) (StoredFile, error) {
	if v.guest() {
		return StoredFile{}, ErrForbidden
	}
	name := cleanFileName(in.Name)
	kind := kindOfName(name)
	if kind == "" {
		return StoredFile{}, fmt.Errorf("%w: only .docx, .xlsx, .pptx, .pdf and .md files", ErrUnsupportedType)
	}
	doc := fileDocument{Lang: in.Lang, Scope: in.Scope, CollectionID: in.CollectionID, HiddenFromAI: in.HiddenFromAI}
	if err := doc.check(); err != nil {
		return StoredFile{}, err
	}
	sp, err := s.receive(OpContent, in.Body)
	if err != nil {
		return StoredFile{}, err
	}
	defer sp.remove()
	if err := checkContent(sp.file, sp.size, kind); err != nil {
		return StoredFile{}, err
	}
	req := struct {
		Name   string       `json:"name"`
		SHA256 string       `json:"sha256"`
		Doc    fileDocument `json:"doc"`
		Keep   bool         `json:"keep"`
	}{name, sp.sha256, doc, in.KeepDuplicate}
	return storeFile(ctx, s, newFile{op: OpContent, owner: v.UserID, name: name, mime: mimeOf[kind], sp: sp}, storeSpec[StoredFile]{
		check: func(tx pgx.Tx) (StoredFile, bool, error) {
			return checkNewFile[StoredFile](ctx, s, tx, v, opID, "upload_file", req, sp.sha256, in.KeepDuplicate)
		},
		opID: opID, opKind: "upload_file", opReq: req,
		finish: func(tx pgx.Tx, _ *recorder, f FileInfo) (StoredFile, error) {
			return s.fileDocument(ctx, tx, v, f, doc, "")
		},
	})
}

// CheckUpload refuses before any byte is sent what UploadFile would refuse
// from its fields alone: a name of no accepted kind, a language or scope
// out of bounds, a size past MaxFileBytes (size 0: unknown) or a malformed
// operation id. It returns the name as UploadFile keeps it.
func CheckUpload(in NewFile, size int64, opID string) (string, error) {
	name := cleanFileName(in.Name)
	if kindOfName(name) == "" {
		return "", fmt.Errorf("%w: only .docx, .xlsx, .pptx, .pdf and .md files", ErrUnsupportedType)
	}
	doc := fileDocument{Lang: in.Lang, Scope: in.Scope, CollectionID: in.CollectionID}
	if err := doc.check(); err != nil {
		return "", err
	}
	if size < 0 {
		return "", invalid("size must not be negative")
	}
	if size > MaxFileBytes {
		return "", ErrTooLarge
	}
	if opID != "" && !opIDPattern.MatchString(opID) {
		return "", invalid("operation id must be 1 to 128 letters, digits or . _ : -")
	}
	return name, nil
}

// receive spools a body after a first look at the switch: a closed switch
// refuses before any byte is read (the transactions check it again).
func (s *Service) receive(op Op, body io.Reader) (*spooled, error) {
	fs, err := s.fileStore()
	if err != nil {
		return nil, err
	}
	sw, err := ReadSwitch(s.statePath)
	if err != nil {
		return nil, err
	}
	if !sw.AllowsWrite(op) {
		return nil, fmt.Errorf("%w: state %s, hold %t", ErrClosed, sw.State, sw.Hold)
	}
	return fs.spool(body)
}

// checkNewFile is the check of a user's new file: a completed request
// with the same operation id answers again (its result R), and the same
// bytes already stored are a DuplicateError unless keep.
func checkNewFile[R any](ctx context.Context, s *Service, tx pgx.Tx, v Viewer, opID, kind string, req any, sha string, keep bool) (R, bool, error) {
	var zero R
	if res, done, err := replayed[any, R](ctx, tx, v.UserID, opID, kind, req); err != nil || done {
		return res, done, err
	}
	if keep {
		return zero, false, nil
	}
	rows, err := tx.Query(ctx, `SELECT `+fileColumns+` FROM kb.files f
		WHERE f.tenant_id = $1 AND f.owner_id = $2 AND f.sha256 = $3 AND f.state = 'ready' AND f.document_id IS NOT NULL
		ORDER BY f.created_at, f.id`, s.tenantID, v.UserID, sha)
	if err != nil {
		return zero, false, fmt.Errorf("kb: same files: %w", err)
	}
	same, err := scanFiles(rows)
	if err != nil {
		return zero, false, err
	}
	if len(same) > 0 {
		return zero, false, &DuplicateError{Existing: same}
	}
	return zero, false, nil
}

// fileDocument makes the private office document of a ready file f of v,
// with f as its version 1.
func (s *Service) fileDocument(ctx context.Context, tx pgx.Tx, v Viewer, f FileInfo, in fileDocument, note string) (StoredFile, error) {
	var collection *string
	if in.CollectionID != "" {
		id, err := s.ownCollection(ctx, tx, v, in.CollectionID)
		if err != nil {
			return StoredFile{}, err
		}
		collection = &id
	}
	title, err := checkTitle(f.Name)
	if err != nil {
		return StoredFile{}, err
	}
	docID := newUUID()
	now := s.now()
	if _, err := tx.Exec(ctx, `
		INSERT INTO kb.documents (id, tenant_id, owner_id, scope, collection_id, title, kind, lang, hidden_from_ai, created_at, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6, 'office', $7, $8, $9, $9)`,
		docID, s.tenantID, v.UserID, string(in.Scope), collection, title, in.Lang, in.HiddenFromAI, now); err != nil {
		return StoredFile{}, fmt.Errorf("kb: create document: %w", err)
	}
	// The version's text is the note that goes with the file (a saved
	// message's caption), or none; its hash stays the file's, the content.
	var markdown *string
	if note != "" {
		markdown = &note
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO kb.versions (id, document_id, version, title, markdown, file_id, author_id, via, content_hash, created_at)
		VALUES ($1, $2, 1, $3, $4, $5, $6, 'editor', $7, $8)`,
		newUUID(), docID, title, markdown, f.ID, v.UserID, f.SHA256, now); err != nil {
		return StoredFile{}, fmt.Errorf("kb: write version: %w", err)
	}
	if _, err := tx.Exec(ctx, `UPDATE kb.files SET document_id = $2 WHERE id = $1`, f.ID, docID); err != nil {
		return StoredFile{}, fmt.Errorf("kb: attach file: %w", err)
	}
	f.DocumentID = docID
	if err := s.queueExtraction(ctx, tx, f); err != nil {
		return StoredFile{}, err
	}
	if err := s.reindex(ctx, tx, docID); err != nil {
		return StoredFile{}, err
	}
	d, err := s.reload(ctx, tx, docID)
	if err != nil {
		return StoredFile{}, err
	}
	return StoredFile{Document: d, File: f}, nil
}

// Download is a file v may read, open for reading; the caller closes Body.
type Download struct {
	File FileInfo
	Body io.ReadCloser
}

// fileReadable is the rule of a file read, as a condition on the files
// row f and its document d with the parameters of scope.args ($4 the file):
// a ready file of a document the viewer may read; for anyone but the owner,
// only the document's current version or one of its article images, so
// earlier drafts stay with the owner.
const fileReadable = `f.state = 'ready' AND f.tenant_id = $1 AND (d.owner_id = $2
	OR f.id = (SELECT v.file_id FROM kb.versions v WHERE v.document_id = d.id ORDER BY v.version DESC LIMIT 1)
	OR EXISTS (SELECT 1 FROM kb.article_images i WHERE i.file_id = f.id AND i.document_id = d.id))`

// OpenFile opens the file id for v under the read rule of its document
// (fileReadable): the owner, anyone for a public document while outsiders
// are served, nobody else; no exception for operators.
func (s *Service) OpenFile(ctx context.Context, v Viewer, id string) (Download, error) {
	fs, err := s.fileStore()
	if err != nil {
		return Download{}, err
	}
	f, key, err := s.readableFile(ctx, v, id)
	if err != nil {
		return Download{}, err
	}
	return openObject(ctx, fs, f, key)
}

// StatFile returns the file id when v may read it, under the rule of
// OpenFile, without opening it: what a download URL is signed for (the
// download checks again through OpenFile).
func (s *Service) StatFile(ctx context.Context, v Viewer, id string) (FileInfo, error) {
	if _, err := s.fileStore(); err != nil {
		return FileInfo{}, err
	}
	f, _, err := s.readableFile(ctx, v, id)
	return f, err
}

// readableFile reads the file id and its object key under fileReadable.
func (s *Service) readableFile(ctx context.Context, v Viewer, id string) (FileInfo, string, error) {
	id, ok := canonicalUUID(id)
	if !ok {
		return FileInfo{}, "", ErrNotFound
	}
	var f FileInfo
	var key string
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		var err error
		f, err = scanFile(tx.QueryRow(ctx, `SELECT `+fileColumns+`, f.object_key FROM kb.files f
			JOIN kb.documents d ON d.id = f.document_id
			WHERE f.id = $4 AND `+readable("d")+` AND `+fileReadable, sc.args(id)...), &key)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("kb: read file: %w", err)
		}
		return nil
	})
	return f, key, err
}

func openObject(ctx context.Context, fs *fileStore, f FileInfo, key string) (Download, error) {
	body, err := fs.objects.Get(ctx, key, 0, -1)
	if errors.Is(err, media.ErrNotFound) {
		// Deleted for good since the read.
		return Download{}, ErrNotFound
	}
	if err != nil {
		return Download{}, fmt.Errorf("kb: read object: %w", err)
	}
	return Download{File: f, Body: body}, nil
}

// SetDownloadHeaders sets the headers of a file download: its stored type,
// never sniffed by the browser, always an attachment under its name (an
// ASCII-safe form for old clients), private and revalidated, and a sandbox
// so a file opened in place runs nothing.
func SetDownloadHeaders(h http.Header, f FileInfo) {
	h.Set("Content-Type", f.MIME)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	h.Set("Cache-Control", "private, no-cache")
	h.Set("Content-Length", strconv.FormatInt(f.Size, 10))
	h.Set("Content-Disposition", contentDisposition(f.Name))
}

// SetInlinePDFHeaders sets the headers of a PDF checked safe (PDFSafe)
// shown in place by the browser's own viewer: those of a download, sandbox
// included (Chrome still shows the PDF inside it), but inline.
func SetInlinePDFHeaders(h http.Header, f FileInfo) {
	SetDownloadHeaders(h, f)
	h.Set("Content-Disposition", strings.Replace(contentDisposition(f.Name), "attachment", "inline", 1))
}

// contentDisposition is an attachment named name (RFC 6266; non-ASCII
// names RFC 2231-encoded by mime.FormatMediaType), or unnamed when the name
// cannot be carried.
func contentDisposition(name string) string {
	if name == "" {
		return "attachment"
	}
	if d := mime.FormatMediaType("attachment", map[string]string{"filename": name}); d != "" {
		return d
	}
	return "attachment"
}
