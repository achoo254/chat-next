package kb

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// Grant is how an outsider reached a shared document (SharedDocument.Grant):
// the document, the secret link that opened it (empty when public) and the
// version shown. The share site signs it into short tickets for the page's
// files; each opening checks it again.
type Grant struct {
	DocumentID string
	LinkID     string
	Version    int
}

// FileUse is what a shared file is opened for.
type FileUse int

const (
	// UseDownload: the file of the shown version, as an attachment.
	UseDownload FileUse = iota
	// UsePDF: the same file, shown in place: only a PDF checked safe.
	UsePDF
	// UseImage: an image the shown Markdown uses (an article image).
	UseImage
)

// OpenSharedFile opens file id for an outsider holding g: while the
// document is still public (or g's link still opens it), its owner's
// account is not being deleted, g.Version is still the version shown, and
// the file is that version's file (UseDownload, UsePDF) or one of the
// document's images (UseImage). A grant that no longer holds is ErrNotFound,
// so revoking a link stops the next download at once; a PDF not checked
// safe is ErrPDFBlocked.
func (s *Service) OpenSharedFile(ctx context.Context, g Grant, id string, use FileUse) (Download, error) {
	fs, err := s.fileStore()
	if err != nil {
		return Download{}, err
	}
	docID, ok := canonicalUUID(g.DocumentID)
	fileID, ok2 := canonicalUUID(id)
	if !ok || !ok2 || g.Version < 1 {
		return Download{}, ErrNotFound
	}
	linkID := ""
	if g.LinkID != "" {
		if linkID, ok = canonicalUUID(g.LinkID); !ok {
			return Download{}, ErrNotFound
		}
	}
	shared := `d.is_public AND $5::uuid IS NULL AND $3::timestamptz IS NOT NULL`
	if linkID != "" {
		shared = `EXISTS (SELECT 1 FROM kb.share_links l WHERE l.id = $5::uuid AND l.document_id = d.id AND ` + liveLink + `)`
	}
	which := `f.id = v.file_id`
	if use == UseImage {
		which = `EXISTS (SELECT 1 FROM kb.article_images i WHERE i.file_id = f.id AND i.document_id = d.id)`
	}
	var f FileInfo
	var key string
	err = s.read(ctx, Guest, func(tx pgx.Tx, sc scope) error {
		var err error
		f, err = scanFile(tx.QueryRow(ctx, `SELECT `+fileColumns+`, f.object_key
			FROM kb.documents d `+sharedVersion(linkID != "")+`
			JOIN kb.files f ON f.id = $4::uuid AND f.state = 'ready' AND f.tenant_id = $1 AND f.document_id = d.id
			WHERE d.id = $2::uuid AND v.version = $6 AND `+which+` AND `+shared+` AND `+liveOwner,
			sc.tenantID, docID, s.now(), fileID, nullIfEmpty(linkID), g.Version), &key)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("kb: read shared file: %w", err)
		}
		return nil
	})
	if err != nil {
		return Download{}, err
	}
	if use == UsePDF && (f.MIME != mimeOf[KindPDF] || f.PDFCheck != PDFSafe) {
		return Download{}, ErrPDFBlocked
	}
	return openObject(ctx, fs, f, key)
}

// articleImages maps the image addresses document id's Markdown uses to
// their ready files.
func articleImages(ctx context.Context, tx pgx.Tx, id string) (map[string]string, error) {
	rows, err := tx.Query(ctx, `SELECT i.legacy_path, i.file_id::text FROM kb.article_images i
		JOIN kb.files f ON f.id = i.file_id AND f.state = 'ready' WHERE i.document_id = $1`, id)
	if err != nil {
		return nil, fmt.Errorf("kb: article images: %w", err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var path, file string
		if err := rows.Scan(&path, &file); err != nil {
			return nil, fmt.Errorf("kb: article images: %w", err)
		}
		out[path] = file
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("kb: article images: %w", err)
	}
	return out, nil
}
