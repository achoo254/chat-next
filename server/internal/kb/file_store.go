package kb

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"app.local/server/internal/media"
	"github.com/jackc/pgx/v5"
)

// MaxFileBytes bounds one stored file. There is no total quota, and the
// knowledge base never counts against the chat's media quota.
const MaxFileBytes = 25 << 20

// Timing of the file cleanup.
const (
	// pendingGrace is how long a pending file may wait for its object
	// before the cleanup deletes both: a write takes seconds once the
	// bytes are on the server.
	pendingGrace = time.Hour
	// objectTrashBatch is how many objects one cleanup transaction deletes.
	objectTrashBatch = 200
)

// Errors of stored files.
var (
	// ErrFilesOff: no object storage is configured for the knowledge base.
	ErrFilesOff = errors.New("kb: file storage is not configured")
	// ErrTooLarge: the file is over MaxFileBytes.
	ErrTooLarge = errors.New("kb: the file is larger than 25 MB")
	// ErrUnsupportedType: the name is none of .docx, .xlsx, .pptx, .pdf,
	// .md (or an article image is no raster image).
	ErrUnsupportedType = errors.New("kb: unsupported file type")
	// ErrWrongContent: the bytes are not what the name says.
	ErrWrongContent = errors.New("kb: the content does not match the file type")
	// ErrEncrypted: a password-protected (or pre-2007) Office file.
	ErrEncrypted = errors.New("kb: the file is password-protected")
	// ErrUnsafeArchive: an Office file that would unpack to too much (a
	// zip bomb) or whose parts overlap.
	ErrUnsafeArchive = errors.New("kb: the file unpacks to too much")
	// ErrStorageFull: the storage disk is almost full; try again later.
	ErrStorageFull = errors.New("kb: server storage is full; try again later")
	// ErrDuplicate: the viewer already stores the same bytes; see
	// DuplicateError.
	ErrDuplicate = errors.New("kb: the same file is already stored")
	// ErrNoFile: the message carries no file stored in the chat, such as a
	// file another app kept that was never downloaded into the chat.
	ErrNoFile = errors.New("kb: the message has no file stored in the chat; download it into the chat first")
)

// DuplicateError lists the viewer's ready files with the same SHA-256:
// nothing was stored. The client asks the user, then sends the file again
// with KeepDuplicate to store a second copy; files are never merged.
type DuplicateError struct {
	Existing []FileInfo
}

func (e *DuplicateError) Error() string {
	return fmt.Sprintf("kb: the same file is already stored (%d)", len(e.Existing))
}

// Is makes errors.Is(err, ErrDuplicate) true.
func (e *DuplicateError) Is(target error) bool { return target == ErrDuplicate }

// FilesConfig is where the knowledge base keeps its files: the chat's media
// objects (keys under kb/), the same free-space floor as the chat's media,
// and a directory for files being received.
type FilesConfig struct {
	Objects media.Objects
	// MinFreeBytes refuses writes that would leave less free on a local
	// storage disk (media.FreeSpaceLow); 0 turns the check off.
	MinFreeBytes int64
	// TempDir holds a received file while it is checked; empty is the
	// system's temporary directory.
	TempDir string
}

// fileStore is the configured storage of the files.
type fileStore struct {
	objects media.Objects
	minFree int64
	tempDir string
}

// EnableFiles connects the object storage. It is called once, before the
// service serves requests; without it every file call is ErrFilesOff.
func (s *Service) EnableFiles(cfg FilesConfig) error {
	if cfg.Objects == nil {
		return errors.New("kb: no object storage")
	}
	dir := cfg.TempDir
	if dir == "" {
		dir = os.TempDir()
	}
	if !filepath.IsAbs(dir) {
		return errors.New("kb: the temporary directory must be absolute")
	}
	s.files = &fileStore{objects: cfg.Objects, minFree: cfg.MinFreeBytes, tempDir: dir}
	return nil
}

func (s *Service) fileStore() (*fileStore, error) {
	if s.files == nil {
		return nil, ErrFilesOff
	}
	return s.files, nil
}

// FileInfo is a stored file as its readers see it.
type FileInfo struct {
	ID         string    `json:"id"`
	DocumentID string    `json:"document_id,omitempty"`
	Name       string    `json:"name"`
	MIME       string    `json:"mime"`
	Size       int64     `json:"size"`
	SHA256     string    `json:"sha256"`
	CreatedAt  time.Time `json:"created_at"`
	// Extraction says how much of the file's text could be read (set on a
	// document's file).
	Extraction *Extraction `json:"extraction,omitempty"`
	// PDFCheck is checkPDF's verdict on a PDF (PDFSafe, PDFActive,
	// PDFUnknown); empty for any other file and for a PDF not checked yet.
	PDFCheck string `json:"pdf_check,omitempty"`
}

// Extraction is the state of a file's text: State queued, running, done
// or failed; Status how much came out (the Extract* values); Missing what
// could not be read, so the reader knows what search does not find.
type Extraction struct {
	State   string   `json:"state"`
	Status  string   `json:"status,omitempty"`
	Missing []string `json:"missing"`
}

// fileColumns are the columns scanFile reads, from the files row alias f.
const fileColumns = `f.id::text, COALESCE(f.document_id::text, ''), f.original_name, f.mime, f.size, f.sha256, f.created_at,
	COALESCE(f.pdf_check, '')`

func scanFile(row pgx.Row, extra ...any) (FileInfo, error) {
	var fi FileInfo
	dest := append([]any{&fi.ID, &fi.DocumentID, &fi.Name, &fi.MIME, &fi.Size, &fi.SHA256, &fi.CreatedAt, &fi.PDFCheck}, extra...)
	return fi, row.Scan(dest...)
}

func scanFiles(rows pgx.Rows) ([]FileInfo, error) {
	defer rows.Close()
	out := []FileInfo{}
	for rows.Next() {
		fi, err := scanFile(rows)
		if err != nil {
			return nil, fmt.Errorf("kb: read files: %w", err)
		}
		out = append(out, fi)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("kb: read files: %w", err)
	}
	return out, nil
}

// spooled is a received file in a temporary file of its own, with its size
// and SHA-256, while it is checked and stored.
type spooled struct {
	file   *os.File
	size   int64
	sha256 string
}

func (sp *spooled) remove() {
	_ = sp.file.Close()
	_ = os.Remove(sp.file.Name())
}

// spool copies body into a temporary file, refusing it past MaxFileBytes.
// Nothing is left behind on an error (a body cut short included).
func (fs *fileStore) spool(body io.Reader) (*spooled, error) {
	if body == nil {
		return nil, invalid("no file")
	}
	if err := fs.checkSpace(MaxFileBytes); err != nil {
		return nil, err
	}
	tmp, err := os.CreateTemp(fs.tempDir, "kb-file-*")
	if err != nil {
		return nil, fmt.Errorf("kb: temporary file: %w", err)
	}
	sp := &spooled{file: tmp}
	ok := false
	defer func() {
		if !ok {
			sp.remove()
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		return nil, fmt.Errorf("kb: temporary file: %w", err)
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(tmp, h), io.LimitReader(body, MaxFileBytes+1))
	if err != nil {
		return nil, fmt.Errorf("kb: receive file: %w", err)
	}
	if n > MaxFileBytes {
		return nil, ErrTooLarge
	}
	sp.size, sp.sha256, ok = n, hex.EncodeToString(h.Sum(nil)), true
	return sp, nil
}

// checkSpace refuses a write of extra bytes that would leave the storage
// disk under its floor, by the rule of the chat's media.
func (fs *fileStore) checkSpace(extra int64) error {
	_, low, err := media.FreeSpaceLow(fs.objects, fs.minFree, extra)
	if err != nil {
		return fmt.Errorf("kb: storage space unknown: %w", err)
	}
	if low {
		return ErrStorageFull
	}
	return nil
}

// newFile is a spooled file to store: whose it is, its name and type.
type newFile struct {
	op    Op
	owner int64
	name  string
	mime  string
	sp    *spooled
}

// storeSpec says what a store does around the object write.
type storeSpec[R any] struct {
	// check runs first in the transaction that records the pending file,
	// after the owner is checked: done ends the store there with res and
	// nothing written (a replay, a duplicate, an image already imported).
	check func(tx pgx.Tx) (res R, done bool, err error)
	// opID, opKind and opReq make the final transaction run at most once
	// per operation id (once).
	opID   string
	opKind string
	opReq  any
	// finish runs in the final transaction once the file is ready: it
	// attaches the file (its document, version, source) and returns the
	// result. What it records goes to the privacy log before the commit.
	finish func(tx pgx.Tx, rec *recorder, f FileInfo) (R, error)
}

// storeFile stores a checked, spooled file as a new object under kb/:
//
//  1. The pending row is committed, with the key and the storage upload,
//     before any object exists. A crash from here on leaves a pending row
//     that the cleanup (PurgeExpired) deletes with its object.
//  2. The object is written as a copy of its own (one uploaded part).
//  3. The row turns ready and finish attaches it, in one transaction.
//
// Any failure after step 1 discards the pending row at once when it can;
// the cleanup covers the rest. Each transaction checks the switch for op.
func storeFile[R any](ctx context.Context, s *Service, nf newFile, spec storeSpec[R]) (R, error) {
	var zero R
	fs, err := s.fileStore()
	if err != nil {
		return zero, err
	}
	// The part and the joined object both take room while it is written.
	if err := fs.checkSpace(2 * nf.sp.size); err != nil {
		return zero, err
	}
	// Checked before any row exists: the verdict is stored with the file.
	pdfCheck := pdfCheckOf(nf.mime, nf.sp)
	id := newUUID()
	key := "kb/" + id
	uploadID, err := fs.objects.CreateMultipart(ctx, key)
	if err != nil {
		return zero, fmt.Errorf("kb: start object: %w", err)
	}
	// Nothing refers to the upload yet: an abort that fails leaves only an
	// empty upload behind, never an object.
	abort := func() { _ = fs.objects.AbortMultipart(context.WithoutCancel(ctx), key, uploadID) }

	var early R
	done := false
	err = s.write(ctx, nf.op, func(tx pgx.Tx) error {
		if err := activeUser(ctx, tx, s.tenantID, nf.owner, true); err != nil {
			return err
		}
		if spec.check != nil {
			var err error
			if early, done, err = spec.check(tx); err != nil || done {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO kb.files (id, tenant_id, owner_id, object_key, sha256, original_name, mime, size, state, upload_id, created_at, pdf_check)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $10, $11)`,
			id, s.tenantID, nf.owner, key, nf.sp.sha256, nf.name, nf.mime, nf.sp.size, uploadID, s.now(), pdfCheck); err != nil {
			return fmt.Errorf("kb: record file: %w", err)
		}
		return nil
	})
	if err != nil || done {
		abort()
		return early, err
	}

	if err := writeObject(ctx, fs.objects, key, uploadID, nf.sp); err != nil {
		s.discardPending(ctx, nf.op, id)
		return zero, err
	}

	var res R
	err = s.writeLogged(ctx, nf.op, func(tx pgx.Tx, rec *recorder) error {
		if err := activeUser(ctx, tx, s.tenantID, nf.owner, true); err != nil {
			return err
		}
		ran := false
		var err error
		res, err = once(ctx, tx, nf.owner, spec.opID, spec.opKind, spec.opReq, func() (R, error) {
			ran = true
			tag, err := tx.Exec(ctx, `UPDATE kb.files SET state = 'ready', upload_id = NULL WHERE id = $1 AND state = 'pending'`, id)
			if err != nil {
				return zero, fmt.Errorf("kb: file ready: %w", err)
			}
			if tag.RowsAffected() != 1 {
				return zero, errors.New("kb: the pending file was removed while it was written")
			}
			f, err := scanFile(tx.QueryRow(ctx, `SELECT `+fileColumns+` FROM kb.files f WHERE f.id = $1`, id))
			if err != nil {
				return zero, fmt.Errorf("kb: read file: %w", err)
			}
			return spec.finish(tx, rec, f)
		})
		if err != nil || ran {
			return err
		}
		// A concurrent request with the same operation id finished first:
		// its answer stands, and this copy goes.
		_, err = trashFiles(ctx, tx, `id = $2 AND state = 'pending'`, s.tenantID, id)
		return err
	})
	if err != nil {
		s.discardPending(ctx, nf.op, id)
		return zero, err
	}
	return res, nil
}

// writeObject writes the spooled bytes as the object key, through the
// storage upload uploadID, in one part.
func writeObject(ctx context.Context, objects media.Objects, key, uploadID string, sp *spooled) error {
	if _, err := sp.file.Seek(0, io.SeekStart); err != nil {
		return fmt.Errorf("kb: read spooled file: %w", err)
	}
	part, err := objects.UploadPart(ctx, key, uploadID, 1, sp.file, sp.size)
	if err != nil {
		return fmt.Errorf("kb: write object: %w", err)
	}
	if err := objects.CompleteMultipart(ctx, key, uploadID, []media.Part{part}); err != nil {
		return fmt.Errorf("kb: write object: %w", err)
	}
	return nil
}

// trashFiles deletes the files of the tenant ($1) matching cond (a
// condition on kb.files with parameters from $2) and queues their objects
// for deletion, in the caller's transaction.
// It returns how many objects it queued.
func trashFiles(ctx context.Context, tx pgx.Tx, cond string, tenantID string, args ...any) (int, error) {
	tag, err := tx.Exec(ctx, `
		WITH gone AS (DELETE FROM kb.files WHERE tenant_id = $1 AND `+cond+` RETURNING object_key, upload_id)
		INSERT INTO public.kb_object_trash (object_key, tenant_id, upload_id)
		SELECT object_key, $1, upload_id FROM gone
		ON CONFLICT (object_key) DO NOTHING`, append([]any{tenantID}, args...)...)
	if err != nil {
		return 0, fmt.Errorf("kb: delete files: %w", err)
	}
	return int(tag.RowsAffected()), nil
}

// discardPending deletes a pending file whose write failed and queues its
// object, then tries the deletion. When the switch refuses it now, the
// cleanup of pending files does it later.
func (s *Service) discardPending(ctx context.Context, op Op, id string) {
	ctx = context.WithoutCancel(ctx)
	if err := s.write(ctx, op, func(tx pgx.Tx) error {
		_, err := trashFiles(ctx, tx, `id = $2 AND state = 'pending'`, s.tenantID, id)
		return err
	}); err != nil {
		return
	}
	_, _ = s.CollectObjects(ctx)
}

// CollectObjects deletes the queued objects of deleted files, only while no
// backup holds the removal lock (media.WhileRemovalAllowed) and only while
// the switch accepts content writes. A key that a file uses again (a
// restore of schema kb alone) leaves the queue with its object kept. It
// returns how many objects it deleted; while a backup runs it deletes none
// and the next run tries again.
func (s *Service) CollectObjects(ctx context.Context) (int, error) {
	fs, err := s.fileStore()
	if err != nil {
		return 0, nil
	}
	deleted := 0
	_, err = media.WhileRemovalAllowed(ctx, s.pool, func() error {
		for {
			n, more, err := s.collectObjectBatch(ctx, fs)
			deleted += n
			if err != nil || !more {
				return err
			}
		}
	})
	return deleted, err
}

// collectObjectBatch deletes up to objectTrashBatch queued objects in one
// transaction; more says the queue may hold others.
func (s *Service) collectObjectBatch(ctx context.Context, fs *fileStore) (deleted int, more bool, err error) {
	err = s.write(ctx, OpContent, func(tx pgx.Tx) error {
		deleted = 0
		rows, err := tx.Query(ctx, `
			SELECT t.object_key, COALESCE(t.upload_id, ''),
				EXISTS (SELECT 1 FROM kb.files f WHERE f.object_key = t.object_key)
			FROM public.kb_object_trash t WHERE t.tenant_id = $1
			ORDER BY t.enqueued_at, t.object_key LIMIT $2 FOR UPDATE SKIP LOCKED`, s.tenantID, objectTrashBatch)
		if err != nil {
			return fmt.Errorf("kb: object trash: %w", err)
		}
		type queued struct {
			key, uploadID string
			used          bool
		}
		list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (queued, error) {
			var q queued
			err := r.Scan(&q.key, &q.uploadID, &q.used)
			return q, err
		})
		if err != nil {
			return fmt.Errorf("kb: object trash: %w", err)
		}
		keys := make([]string, 0, len(list))
		for _, q := range list {
			keys = append(keys, q.key)
			if q.used {
				continue
			}
			if q.uploadID != "" {
				if err := fs.objects.AbortMultipart(ctx, q.key, q.uploadID); err != nil && !errors.Is(err, media.ErrNotFound) {
					return fmt.Errorf("kb: abort object upload: %w", err)
				}
			}
			// Deleting an object that is already gone succeeds, so a batch
			// whose commit failed is simply done again.
			if err := fs.objects.Delete(ctx, q.key); err != nil {
				return fmt.Errorf("kb: delete object: %w", err)
			}
			deleted++
		}
		more = len(keys) == objectTrashBatch
		if len(keys) == 0 {
			return nil
		}
		if _, err := tx.Exec(ctx, `DELETE FROM public.kb_object_trash WHERE object_key = ANY($1)`, keys); err != nil {
			return fmt.Errorf("kb: object trash: %w", err)
		}
		return nil
	})
	if err != nil {
		return 0, false, err
	}
	return deleted, more, nil
}

// trashPendingFiles deletes the files still pending after pendingGrace (a
// write cut short by a crash) and queues their objects and uploads.
func (s *Service) trashPendingFiles(ctx context.Context) (int, error) {
	var n int
	err := s.write(ctx, OpContent, func(tx pgx.Tx) error {
		var err error
		n, err = trashFiles(ctx, tx, `state = 'pending' AND created_at < $2`, s.tenantID, s.now().Add(-pendingGrace))
		return err
	})
	return n, err
}
