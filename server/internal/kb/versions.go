package kb

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// VersionInfo is one saved version, without its text.
type VersionInfo struct {
	Version      int       `json:"version"`
	Title        string    `json:"title"`
	AuthorID     int64     `json:"author_id"`
	Via          string    `json:"via"`
	AIMade       bool      `json:"ai_made"`
	Summary      string    `json:"summary,omitempty"`
	RestoredFrom int       `json:"restored_from,omitempty"`
	ContentHash  string    `json:"content_hash"`
	CreatedAt    time.Time `json:"created_at"`
}

// Version is one saved version with its text.
type Version struct {
	VersionInfo
	Markdown string `json:"markdown"`
}

const versionColumns = `version, title, author_id, via, ai_made, COALESCE(summary, ''), COALESCE(restored_from, 0), content_hash, created_at`

func scanVersionInfo(row pgx.Row, extra ...any) (VersionInfo, error) {
	var vi VersionInfo
	dest := append([]any{&vi.Version, &vi.Title, &vi.AuthorID, &vi.Via, &vi.AIMade, &vi.Summary, &vi.RestoredFrom, &vi.ContentHash, &vi.CreatedAt}, extra...)
	return vi, row.Scan(dest...)
}

// ListVersions returns the history of a document v may read, newest first.
// Its owner sees every version; anyone else only the current one, so
// earlier drafts stay with the owner.
func (s *Service) ListVersions(ctx context.Context, v Viewer, id string) ([]VersionInfo, error) {
	var out []VersionInfo
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		d, err := readableDocument(ctx, tx, sc, id)
		if err != nil {
			return err
		}
		from := 1
		if d.OwnerID != sc.viewer {
			from = d.Version
		}
		rows, err := tx.Query(ctx, `SELECT `+versionColumns+` FROM kb.versions WHERE document_id = $1 AND version >= $2 ORDER BY version DESC`, d.ID, from)
		if err != nil {
			return fmt.Errorf("kb: list versions: %w", err)
		}
		defer rows.Close()
		out = []VersionInfo{}
		for rows.Next() {
			vi, err := scanVersionInfo(rows)
			if err != nil {
				return fmt.Errorf("kb: list versions: %w", err)
			}
			out = append(out, vi)
		}
		return rows.Err()
	})
	return out, err
}

// GetVersion returns version n of a document v may read, under the rule of
// ListVersions.
func (s *Service) GetVersion(ctx context.Context, v Viewer, id string, n int) (Version, error) {
	var out Version
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		d, err := readableDocument(ctx, tx, sc, id)
		if err != nil {
			return err
		}
		out, err = versionOf(ctx, tx, d, sc.viewer, n)
		return err
	})
	return out, err
}

func versionOf(ctx context.Context, tx pgx.Tx, d Document, viewer int64, n int) (Version, error) {
	if n < 1 || (d.OwnerID != viewer && n != d.Version) {
		return Version{}, ErrNotFound
	}
	var markdown *string
	vi, err := scanVersionInfo(tx.QueryRow(ctx, `SELECT `+versionColumns+`, markdown FROM kb.versions WHERE document_id = $1 AND version = $2`, d.ID, n), &markdown)
	if errors.Is(err, pgx.ErrNoRows) {
		return Version{}, ErrNotFound
	}
	if err != nil {
		return Version{}, fmt.Errorf("kb: read version: %w", err)
	}
	out := Version{VersionInfo: vi}
	if markdown != nil {
		out.Markdown = *markdown
	}
	return out, nil
}

// RestoreVersion writes version n of v's document again as a new version
// (the current text stays in the history), made from BaseVersion like an
// edit: a stale base is a ConflictError. On a shared document it is
// logged like an edit (recordSharedEdit).
func (s *Service) RestoreVersion(ctx context.Context, v Viewer, id string, n, baseVersion int, opID string) (Document, error) {
	req := struct {
		ID   string `json:"id"`
		N    int    `json:"n"`
		Base int    `json:"base"`
	}{id, n, baseVersion}
	return writeOnceLogged(ctx, s, v, opID, "restore_version", req, func(tx pgx.Tx, rec *recorder) (Document, error) {
		d, err := s.ownDocument(ctx, tx, v, id, notTrashed)
		if err != nil {
			return Document{}, err
		}
		old, err := versionOf(ctx, tx, d, v.UserID, n)
		if err != nil {
			return Document{}, err
		}
		var markdown *string
		if err := tx.QueryRow(ctx, `SELECT markdown FROM kb.versions WHERE document_id = $1 AND version = $2`, d.ID, n).Scan(&markdown); err != nil {
			return Document{}, fmt.Errorf("kb: read version: %w", err)
		}
		if markdown == nil {
			return Document{}, invalid("version %d holds a file, not text", n)
		}
		title := old.Title
		if title == "" {
			title = d.Title
		}
		out, err := s.newVersion(ctx, tx, v, d, baseVersion, title, *markdown, "restore", "", n)
		if err != nil {
			return Document{}, err
		}
		return out, s.recordSharedEdit(ctx, tx, rec, d, out)
	})
}
