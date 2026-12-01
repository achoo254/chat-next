package kb

import (
	"context"
	"errors"
	"fmt"
	"io"

	"github.com/jackc/pgx/v5"
)

// ErrPDFBlocked: the file is not a PDF the browser may show itself (it
// holds a script or an action that starts by itself, or it could not be
// checked); its text and its download stay.
var ErrPDFBlocked = errors.New("kb: this PDF is not shown in the browser; read its text or download it")

// ViewablePDF returns the PDF file id when v may read it and the browser
// may show it (PDFSafe). A PDF stored before the check existed is checked
// now, and the verdict kept when the switch allows the write.
func (s *Service) ViewablePDF(ctx context.Context, v Viewer, id string) (FileInfo, error) {
	fs, err := s.fileStore()
	if err != nil {
		return FileInfo{}, err
	}
	f, key, err := s.readableFile(ctx, v, id)
	if err != nil {
		return FileInfo{}, err
	}
	if f.MIME != mimeOf[KindPDF] {
		return FileInfo{}, invalid("only a PDF is shown in the browser")
	}
	if f.PDFCheck == "" {
		if f.PDFCheck, err = s.checkStoredPDF(ctx, fs, f, key); err != nil {
			return FileInfo{}, err
		}
	}
	if f.PDFCheck != PDFSafe {
		return f, ErrPDFBlocked
	}
	return f, nil
}

// OpenViewablePDF opens the file id for v to be shown in place: under the
// rule of OpenFile, and only while it is a PDF checked safe. The verdict is
// read again here, so a URL signed for showing never shows anything else.
func (s *Service) OpenViewablePDF(ctx context.Context, v Viewer, id string) (Download, error) {
	fs, err := s.fileStore()
	if err != nil {
		return Download{}, err
	}
	f, key, err := s.readableFile(ctx, v, id)
	if err != nil {
		return Download{}, err
	}
	if f.MIME != mimeOf[KindPDF] || f.PDFCheck != PDFSafe {
		return Download{}, ErrPDFBlocked
	}
	return openObject(ctx, fs, f, key)
}

// checkStoredPDF checks a stored PDF and keeps the verdict. The verdict is
// derived from bytes that never change, so a switch that refuses the write
// only means the check runs again next time.
func (s *Service) checkStoredPDF(ctx context.Context, fs *fileStore, f FileInfo, key string) (string, error) {
	dl, err := openObject(ctx, fs, f, key)
	if err != nil {
		return "", err
	}
	sp, err := fs.spool(dl.Body)
	_ = dl.Body.Close()
	if err != nil {
		return "", err
	}
	defer sp.remove()
	verdict := checkPDF(sp.file, sp.size)
	err = s.write(ctx, OpContent, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE kb.files SET pdf_check = $2 WHERE id = $1 AND pdf_check IS NULL`, f.ID, verdict)
		return err
	})
	if err != nil && !errors.Is(err, ErrClosed) {
		return "", fmt.Errorf("kb: keep pdf check: %w", err)
	}
	return verdict, nil
}

// FileText is the text extracted from a file, with how its extraction
// went; Text is empty until the extraction is done.
type FileText struct {
	Text       string
	Extraction *Extraction
}

// FileText returns the extracted text of the file id under the read rule
// of OpenFile: what is read in place of a file the browser does not show.
func (s *Service) FileText(ctx context.Context, v Viewer, id string) (FileText, error) {
	id, ok := canonicalUUID(id)
	if !ok {
		return FileText{}, ErrNotFound
	}
	var out FileText
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		var found bool
		var state, status, text *string
		var missing []string
		err := tx.QueryRow(ctx, `SELECT true, e.state, e.status, e.missing, CASE WHEN e.state = 'done' THEN e.text END
			FROM kb.files f JOIN kb.documents d ON d.id = f.document_id
			LEFT JOIN kb.extractions e ON e.file_id = f.id
			WHERE f.id = $4 AND `+readable("d")+` AND `+fileReadable, sc.args(id)...).Scan(&found, &state, &status, &missing, &text)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("kb: read file text: %w", err)
		}
		if state != nil {
			out.Extraction = &Extraction{State: *state, Missing: nonNil(missing)}
			if status != nil {
				out.Extraction.Status = *status
			}
		}
		if text != nil {
			out.Text = *text
		}
		return nil
	})
	return out, err
}

// FileVersion is a new file for v's stored-file document, made from
// BaseVersion: what the Office editor saves.
type FileVersion struct {
	DocumentID  string
	BaseVersion int
	Body        io.Reader
}

// editableKinds are the files a new version may replace: the Office kinds
// the editor opens.
var editableKinds = map[FileKind]bool{KindDOCX: true, KindXLSX: true, KindPPTX: true}

// UploadVersion stores the file of in as the next version of v's document,
// keeping its name and the note that goes with it. The content must be of
// the kind of the current file. A version other than BaseVersion is a
// ConflictError and nothing is stored; the same bytes as the current file
// store nothing and return the document as it is. A new version of a
// shared document is logged (recordSharedEdit).
func (s *Service) UploadVersion(ctx context.Context, v Viewer, in FileVersion, opID string) (StoredFile, error) {
	if v.guest() {
		return StoredFile{}, ErrForbidden
	}
	if in.BaseVersion < 1 {
		return StoredFile{}, invalid("base version must be at least 1")
	}
	var current FileInfo
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		d, err := readableDocument(ctx, tx, sc, in.DocumentID)
		if err != nil {
			return err
		}
		if d.OwnerID != v.UserID {
			return ErrForbidden
		}
		if d.File == nil {
			return invalid("the document holds no file")
		}
		current = *d.File
		return nil
	})
	if err != nil {
		return StoredFile{}, err
	}
	kind := kindOfName(current.Name)
	if !editableKinds[kind] {
		return StoredFile{}, fmt.Errorf("%w: only a Word, Excel or PowerPoint file gets a new version", ErrUnsupportedType)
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
		ID     string `json:"id"`
		Base   int    `json:"base"`
		SHA256 string `json:"sha256"`
	}{in.DocumentID, in.BaseVersion, sp.sha256}
	// own locks the document and holds it to what the upload was made from.
	own := func(tx pgx.Tx) (Document, error) {
		d, err := s.ownDocument(ctx, tx, v, in.DocumentID, notTrashed)
		if err != nil {
			return Document{}, err
		}
		if d.Version != in.BaseVersion {
			return Document{}, &ConflictError{Current: d.Version}
		}
		if d.File == nil || kindOfName(d.File.Name) != kind {
			return Document{}, invalid("the document no longer holds a .%s file", kind)
		}
		return d, nil
	}
	return storeFile(ctx, s, newFile{op: OpContent, owner: v.UserID, name: current.Name, mime: mimeOf[kind], sp: sp}, storeSpec[StoredFile]{
		check: func(tx pgx.Tx) (StoredFile, bool, error) {
			if res, done, err := replayed[any, StoredFile](ctx, tx, v.UserID, opID, "upload_version", req); err != nil || done {
				return res, done, err
			}
			d, err := own(tx)
			if err != nil {
				return StoredFile{}, false, err
			}
			if d.File.SHA256 == sp.sha256 {
				return StoredFile{Document: d, File: *d.File}, true, nil
			}
			return StoredFile{}, false, nil
		},
		opID: opID, opKind: "upload_version", opReq: req,
		finish: func(tx pgx.Tx, rec *recorder, f FileInfo) (StoredFile, error) {
			d, err := own(tx)
			if err != nil {
				return StoredFile{}, err
			}
			// The note that goes with the file (a saved message's caption) stays.
			var note *string
			if err := tx.QueryRow(ctx, `SELECT markdown FROM kb.versions WHERE document_id = $1 AND version = $2`, d.ID, d.Version).Scan(&note); err != nil {
				return StoredFile{}, fmt.Errorf("kb: read version: %w", err)
			}
			now := s.now()
			if _, err := tx.Exec(ctx, `
				INSERT INTO kb.versions (id, document_id, version, title, markdown, file_id, author_id, via, content_hash, created_at)
				VALUES ($1, $2, $3, $4, $5, $6, $7, 'editor', $8, $9)`,
				newUUID(), d.ID, d.Version+1, d.Title, note, f.ID, v.UserID, f.SHA256, now); err != nil {
				return StoredFile{}, fmt.Errorf("kb: write version: %w", err)
			}
			if _, err := tx.Exec(ctx, `UPDATE kb.documents SET updated_at = $2 WHERE id = $1`, d.ID, now); err != nil {
				return StoredFile{}, fmt.Errorf("kb: update document: %w", err)
			}
			if _, err := tx.Exec(ctx, `UPDATE kb.files SET document_id = $2 WHERE id = $1`, f.ID, d.ID); err != nil {
				return StoredFile{}, fmt.Errorf("kb: attach file: %w", err)
			}
			f.DocumentID = d.ID
			if err := s.queueExtraction(ctx, tx, f); err != nil {
				return StoredFile{}, err
			}
			if err := s.reindex(ctx, tx, d.ID); err != nil {
				return StoredFile{}, err
			}
			out, err := s.reload(ctx, tx, d.ID)
			if err != nil {
				return StoredFile{}, err
			}
			if err := s.recordSharedEdit(ctx, tx, rec, d, out); err != nil {
				return StoredFile{}, err
			}
			return StoredFile{Document: out, File: f}, nil
		},
	})
}
