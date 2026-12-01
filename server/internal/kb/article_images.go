package kb

import (
	"context"
	"errors"
	"fmt"
	"io"
	"regexp"

	"github.com/jackc/pgx/v5"
)

// legacyPathPattern is an address an imported article used for an image:
// a path on the previous knowledge base's host (such as /content-img/x.png),
// as kb.article_images checks it.
var legacyPathPattern = regexp.MustCompile(`^/[^\s"'()<>]{1,511}$`)

// ArticleImage is an image an imported article shows, stored as a file of
// the article's document.
type ArticleImage struct {
	// OwnerID owns the document.
	OwnerID    int64
	DocumentID string
	// LegacyPath is the address the Markdown uses, kept as written.
	LegacyPath string
	// Name is the image's file name.
	Name string
	Body io.Reader
}

// ImportArticleImage stores an image of an imported document and maps its
// address in the Markdown to it; the Markdown is never changed. It runs
// with the import (the switch allows OpImport). The same image imported
// again for the same address returns the stored file; another image for an
// address already mapped is ErrInvalid.
func (s *Service) ImportArticleImage(ctx context.Context, in ArticleImage) (FileInfo, error) {
	if in.OwnerID <= 0 {
		return FileInfo{}, ErrForbidden
	}
	if !legacyPathPattern.MatchString(in.LegacyPath) {
		return FileInfo{}, invalid("the image address must be a path of at most 512 characters")
	}
	docID, ok := canonicalUUID(in.DocumentID)
	if !ok {
		return FileInfo{}, ErrNotFound
	}
	name := cleanFileName(in.Name)
	sp, err := s.receive(OpImport, in.Body)
	if err != nil {
		return FileInfo{}, err
	}
	defer sp.remove()
	mime, err := checkImage(sp.file, sp.size)
	if err != nil {
		return FileInfo{}, err
	}
	return storeFile(ctx, s, newFile{op: OpImport, owner: in.OwnerID, name: name, mime: mime, sp: sp}, storeSpec[FileInfo]{
		check: func(tx pgx.Tx) (FileInfo, bool, error) {
			var owner int64
			err := tx.QueryRow(ctx, `SELECT owner_id FROM kb.documents WHERE id = $1 AND tenant_id = $2 FOR SHARE`, docID, s.tenantID).Scan(&owner)
			if errors.Is(err, pgx.ErrNoRows) || (err == nil && owner != in.OwnerID) {
				return FileInfo{}, false, ErrNotFound
			}
			if err != nil {
				return FileInfo{}, false, fmt.Errorf("kb: read document: %w", err)
			}
			f, err := scanFile(tx.QueryRow(ctx, `SELECT `+fileColumns+` FROM kb.article_images i JOIN kb.files f ON f.id = i.file_id
				WHERE i.document_id = $1 AND i.legacy_path = $2`, docID, in.LegacyPath))
			switch {
			case errors.Is(err, pgx.ErrNoRows):
				return FileInfo{}, false, nil
			case err != nil:
				return FileInfo{}, false, fmt.Errorf("kb: read article image: %w", err)
			case f.SHA256 != sp.sha256:
				return FileInfo{}, false, invalid("%s is already another image of this document", in.LegacyPath)
			}
			return f, true, nil
		},
		finish: func(tx pgx.Tx, _ *recorder, f FileInfo) (FileInfo, error) {
			if _, err := tx.Exec(ctx, `UPDATE kb.files SET document_id = $2 WHERE id = $1`, f.ID, docID); err != nil {
				return FileInfo{}, fmt.Errorf("kb: attach image: %w", err)
			}
			if _, err := tx.Exec(ctx, `INSERT INTO kb.article_images (document_id, legacy_path, file_id) VALUES ($1, $2, $3)`,
				docID, in.LegacyPath, f.ID); err != nil {
				return FileInfo{}, fmt.Errorf("kb: map article image: %w", err)
			}
			f.DocumentID = docID
			return f, nil
		},
	})
}

// ArticleImages returns, for a document v may read, the stored file of
// each image address its Markdown uses (address to file id), to pass to
// RewriteImagePaths when the document is shown.
func (s *Service) ArticleImages(ctx context.Context, v Viewer, documentID string) (map[string]string, error) {
	out := map[string]string{}
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		d, err := readableDocument(ctx, tx, sc, documentID)
		if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT i.legacy_path, i.file_id::text FROM kb.article_images i
			JOIN kb.files f ON f.id = i.file_id AND f.state = 'ready'
			WHERE i.document_id = $1`, d.ID)
		if err != nil {
			return fmt.Errorf("kb: article images: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var path, id string
			if err := rows.Scan(&path, &id); err != nil {
				return fmt.Errorf("kb: article images: %w", err)
			}
			out[path] = id
		}
		return rows.Err()
	})
	return out, err
}

// OpenLegacyImage opens the image an old address names, for v: only
// through a document v may read that uses it (the owner's own first). An
// image used only by documents v may not read is ErrNotFound, so a private
// article's image never opens by its old address.
func (s *Service) OpenLegacyImage(ctx context.Context, v Viewer, legacyPath string) (Download, error) {
	fs, err := s.fileStore()
	if err != nil {
		return Download{}, err
	}
	if !legacyPathPattern.MatchString(legacyPath) {
		return Download{}, ErrNotFound
	}
	var f FileInfo
	var key string
	err = s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		var err error
		f, err = scanFile(tx.QueryRow(ctx, `SELECT `+fileColumns+`, f.object_key FROM kb.article_images i
			JOIN kb.files f ON f.id = i.file_id
			JOIN kb.documents d ON d.id = i.document_id AND d.id = f.document_id
			WHERE i.legacy_path = $4 AND `+readable("d")+` AND `+fileReadable+`
			ORDER BY d.owner_id = $2 DESC, d.created_at, d.id LIMIT 1`, sc.args(legacyPath)...), &key)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("kb: read article image: %w", err)
		}
		return nil
	})
	if err != nil {
		return Download{}, err
	}
	return openObject(ctx, fs, f, key)
}

// imageTargets finds the addresses an image or link points to in Markdown
// and HTML: the target of ](...) (optionally in <>), and src= or href=.
var imageTargets = regexp.MustCompile(`(\]\(\s*<?)([^\s)>]+)|(\b(?:src|href)\s*=\s*["'])([^"']+)`)

// RewriteImagePaths returns markdown with every image or link address in
// urls replaced by its URL, for display only: the stored Markdown keeps
// its old addresses. Addresses not in urls stay as written.
func RewriteImagePaths(markdown string, urls map[string]string) string {
	if len(urls) == 0 {
		return markdown
	}
	return imageTargets.ReplaceAllStringFunc(markdown, func(m string) string {
		sub := imageTargets.FindStringSubmatch(m)
		prefix, target := sub[1], sub[2]
		if prefix == "" {
			prefix, target = sub[3], sub[4]
		}
		if u, ok := urls[target]; ok {
			return prefix + u
		}
		return m
	})
}
