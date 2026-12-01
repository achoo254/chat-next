package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"app.local/server/internal/kb"
	"github.com/jackc/pgx/v5"
)

// The source: the database of the previous knowledge base (kb-next), read in
// one read-only snapshot, its files directory, and the article images of its
// web build. Nothing here writes to any of them.

// importedTables are the source tables the import reads; every other table
// of schema public is counted as not moved.
var importedTables = []string{"users", "spaces", "collections", "documents", "document_versions", "files", "links",
	"share_links", "reading_progress", "favorites", "memory_undos"}

// derivedTables are rebuilt in the chat rather than copied: counted apart.
var derivedTables = map[string]string{"chunks": "chunks (rebuilt as the search index)", "extract_jobs": "extract_jobs (queued again)"}

// source reads the previous knowledge base.
type source struct {
	conn     *pgx.Conn
	filesDir string
	images   string
}

// reviewExtra is what the owner reads besides kb.ImportReview: the items that
// are not moved (Copilot questions, journey steps), whole.
type reviewExtra struct {
	CopilotQuestions []map[string]any `json:"copilot_questions"`
	JourneySteps     []map[string]any `json:"journey_steps"`
}

// read takes the snapshot in one REPEATABLE READ, READ ONLY transaction.
func (s *source) read(ctx context.Context, withReview bool) (*kb.LegacySnapshot, *reviewExtra, error) {
	snap := &kb.LegacySnapshot{NotMoved: map[string]int{}}
	extra := &reviewExtra{}
	err := pgx.BeginTxFunc(ctx, s.conn, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		if err := readRows(ctx, tx, `SELECT id::text, sub, memory_paused, memory_sensitive, (removed_at IS NOT NULL OR deleted_at IS NOT NULL)
			FROM public.users`, func(r pgx.Rows) error {
			var u kb.LegacyUser
			if err := r.Scan(&u.ID, &u.Sub, &u.MemoryPaused, &u.MemorySensitive, &u.Gone); err != nil {
				return err
			}
			snap.Users = append(snap.Users, u)
			return nil
		}); err != nil {
			return fmt.Errorf("users: %w", err)
		}
		if err := readRows(ctx, tx, `SELECT id::text, name_vi, kind::text = 'personal', coalesce(owner_id::text, ''), hidden, sort_order, created_at
			FROM public.spaces`, func(r pgx.Rows) error {
			var v kb.LegacySpace
			if err := r.Scan(&v.ID, &v.Name, &v.Personal, &v.OwnerID, &v.Hidden, &v.SortOrder, &v.CreatedAt); err != nil {
				return err
			}
			snap.Spaces = append(snap.Spaces, v)
			return nil
		}); err != nil {
			return fmt.Errorf("spaces: %w", err)
		}
		if err := readRows(ctx, tx, `SELECT id::text, space_id::text, name_vi, sort_order, coalesce(purpose, ''), created_at FROM public.collections`,
			func(r pgx.Rows) error {
				var v kb.LegacyCollection
				if err := r.Scan(&v.ID, &v.SpaceID, &v.Name, &v.SortOrder, &v.Purpose, &v.CreatedAt); err != nil {
					return err
				}
				snap.Collections = append(snap.Collections, v)
				return nil
			}); err != nil {
			return fmt.Errorf("collections: %w", err)
		}
		if err := readRows(ctx, tx, `SELECT id::text, space_id::text, coalesce(collection_id::text, ''), title, type::text, lang::text,
			coalesce(translation_group_id::text, ''), status::text, hidden, author_id::text, tags, sort_order, coalesce(content_hash, ''),
			created_at, updated_at, deleted_at FROM public.documents`, func(r pgx.Rows) error {
			var d kb.LegacyDocument
			if err := r.Scan(&d.ID, &d.SpaceID, &d.CollectionID, &d.Title, &d.Type, &d.Lang, &d.TranslationGroupID, &d.Status, &d.Hidden,
				&d.AuthorID, &d.Tags, &d.SortOrder, &d.ContentHash, &d.CreatedAt, &d.UpdatedAt, &d.DeletedAt); err != nil {
				return err
			}
			snap.Documents = append(snap.Documents, d)
			return nil
		}); err != nil {
			return fmt.Errorf("documents: %w", err)
		}
		if err := readRows(ctx, tx, `SELECT id::text, document_id::text, version, markdown, coalesce(file_id::text, ''), editor_id::text, via::text,
			ai_made, summary, restored_from, created_at, updated_at FROM public.document_versions`, func(r pgx.Rows) error {
			var v kb.LegacyVersion
			if err := r.Scan(&v.ID, &v.DocumentID, &v.Version, &v.Markdown, &v.FileID, &v.EditorID, &v.Via, &v.AIMade, &v.Summary,
				&v.RestoredFrom, &v.CreatedAt, &v.UpdatedAt); err != nil {
				return err
			}
			snap.Versions = append(snap.Versions, v)
			return nil
		}); err != nil {
			return fmt.Errorf("document_versions: %w", err)
		}
		if err := readRows(ctx, tx, `SELECT id::text, storage_key, original_name, mime, size, sha256, owner_id::text, coalesce(document_id::text, ''),
			created_at FROM public.files`, func(r pgx.Rows) error {
			var f kb.LegacyFile
			if err := r.Scan(&f.ID, &f.StorageKey, &f.Name, &f.MIME, &f.Size, &f.SHA256, &f.OwnerID, &f.DocumentID, &f.CreatedAt); err != nil {
				return err
			}
			snap.Files = append(snap.Files, f)
			return nil
		}); err != nil {
			return fmt.Errorf("files: %w", err)
		}
		if err := readRows(ctx, tx, `SELECT id::text, source_id::text, target_id::text, kind::text, label, created_at FROM public.links`,
			func(r pgx.Rows) error {
				var l kb.LegacyLink
				if err := r.Scan(&l.ID, &l.SourceID, &l.TargetID, &l.Kind, &l.Label, &l.CreatedAt); err != nil {
					return err
				}
				snap.Links = append(snap.Links, l)
				return nil
			}); err != nil {
			return fmt.Errorf("links: %w", err)
		}
		if err := readRows(ctx, tx, `SELECT id::text, document_id::text, token_hash, last4, created_by::text, expires_at, revoked_at, created_at
			FROM public.share_links`, func(r pgx.Rows) error {
			var l kb.LegacyShareLink
			if err := r.Scan(&l.ID, &l.DocumentID, &l.TokenHash, &l.Last4, &l.CreatedBy, &l.ExpiresAt, &l.RevokedAt, &l.CreatedAt); err != nil {
				return err
			}
			snap.ShareLinks = append(snap.ShareLinks, l)
			return nil
		}); err != nil {
			return fmt.Errorf("share_links: %w", err)
		}
		if err := readRows(ctx, tx, `SELECT user_id::text, document_id::text, progress, anchor, updated_at FROM public.reading_progress`,
			func(r pgx.Rows) error {
				var v kb.LegacyReading
				if err := r.Scan(&v.UserID, &v.DocumentID, &v.Progress, &v.Anchor, &v.UpdatedAt); err != nil {
					return err
				}
				snap.Reading = append(snap.Reading, v)
				return nil
			}); err != nil {
			return fmt.Errorf("reading_progress: %w", err)
		}
		if err := readRows(ctx, tx, `SELECT user_id::text, document_id::text, created_at FROM public.favorites`, func(r pgx.Rows) error {
			var v kb.LegacyFavorite
			if err := r.Scan(&v.UserID, &v.DocumentID, &v.CreatedAt); err != nil {
				return err
			}
			snap.Favorites = append(snap.Favorites, v)
			return nil
		}); err != nil {
			return fmt.Errorf("favorites: %w", err)
		}
		if err := readRows(ctx, tx, `SELECT token_hash, user_id::text, document_id::text, action, previous_version, written_version, line,
			expires_at, used_at, created_at FROM public.memory_undos`, func(r pgx.Rows) error {
			var m kb.LegacyMemoryUndo
			if err := r.Scan(&m.TokenHash, &m.UserID, &m.DocumentID, &m.Action, &m.PreviousVersion, &m.WrittenVersion, &m.Line,
				&m.ExpiresAt, &m.UsedAt, &m.CreatedAt); err != nil {
				return err
			}
			snap.MemoryUndos = append(snap.MemoryUndos, m)
			return nil
		}); err != nil {
			return fmt.Errorf("memory_undos: %w", err)
		}
		if err := s.countNotMoved(ctx, tx, snap); err != nil {
			return err
		}
		if withReview {
			return readReview(ctx, tx, extra)
		}
		return nil
	})
	if err != nil {
		return nil, nil, fmt.Errorf("read the source: %w", err)
	}
	if err := s.checkFiles(snap); err != nil {
		return nil, nil, err
	}
	if snap.Images, err = readImages(s.images); err != nil {
		return nil, nil, err
	}
	return snap, extra, nil
}

func readRows(ctx context.Context, tx pgx.Tx, sql string, each func(pgx.Rows) error) error {
	rows, err := tx.Query(ctx, sql)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if err := each(rows); err != nil {
			return err
		}
	}
	return rows.Err()
}

// countNotMoved counts every other table of the source, and what of the
// imported tables is left out.
func (s *source) countNotMoved(ctx context.Context, tx pgx.Tx, snap *kb.LegacySnapshot) error {
	rows, err := tx.Query(ctx, `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`)
	if err != nil {
		return fmt.Errorf("list tables: %w", err)
	}
	tables, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return fmt.Errorf("list tables: %w", err)
	}
	for _, t := range tables {
		if slices.Contains(importedTables, t) {
			continue
		}
		var n int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM public.`+pgx.Identifier{t}.Sanitize()).Scan(&n); err != nil {
			return fmt.Errorf("count %s: %w", t, err)
		}
		name := t
		if d, ok := derivedTables[t]; ok {
			name = d
		}
		snap.NotMoved[name] = n
	}
	var remix, settings int
	if err := tx.QueryRow(ctx, `SELECT (SELECT count(*) FROM public.share_links WHERE access::text <> 'view'),
		(SELECT count(*) FROM public.users)`).Scan(&remix, &settings); err != nil {
		return fmt.Errorf("count fields: %w", err)
	}
	snap.NotMoved["share_links.access remix (read only in the chat)"] = remix
	snap.NotMoved["users (account settings: language, theme, interests)"] = settings
	snap.NotMoved["spaces and collections (English names, colours, art)"] = len(snap.Spaces) + len(snap.Collections)
	return nil
}

// readReview reads the items that are not moved, for the owner's review.
func readReview(ctx context.Context, tx pgx.Tx, extra *reviewExtra) error {
	read := func(sql string, into *[]map[string]any) error {
		rows, err := tx.Query(ctx, sql)
		if err != nil {
			return err
		}
		list, err := pgx.CollectRows(rows, pgx.RowToMap)
		if err != nil {
			return err
		}
		*into = list
		return nil
	}
	if err := read(`SELECT id::text, task::text, question, selection, answer, created_at FROM public.copilot_questions ORDER BY created_at`,
		&extra.CopilotQuestions); err != nil {
		return fmt.Errorf("copilot questions: %w", err)
	}
	if err := read(`SELECT journey_id::text, position, kind::text, title, coalesce(document_id::text, '') AS document_id, note, minutes
		FROM public.journey_steps ORDER BY journey_id, position`, &extra.JourneySteps); err != nil {
		return fmt.Errorf("journey steps: %w", err)
	}
	return nil
}

// checkFiles makes sure each stored file is in the files directory with the
// SHA-256 and size its row says.
func (s *source) checkFiles(snap *kb.LegacySnapshot) error {
	var bad []string
	for _, f := range snap.Files {
		sum, size, err := fileSum(s.openFile, f.StorageKey)
		if err != nil {
			bad = append(bad, fmt.Sprintf("%s: %v", f.ID, err))
			continue
		}
		if sum != f.SHA256 || size != f.Size {
			bad = append(bad, f.ID+": differs from its SHA-256 or size")
		}
	}
	if len(bad) > 0 {
		return fmt.Errorf("%w: %d stored files are missing or differ:\n%s", kb.ErrImportStop, len(bad), strings.Join(bad, "\n"))
	}
	return nil
}

// openFile opens a stored file by its storage key, which must be a plain
// name inside the files directory.
func (s *source) openFile(key string) (io.ReadCloser, error) {
	if key == "" || key != filepath.Base(key) || strings.HasPrefix(key, ".") {
		return nil, errors.New("not a plain storage key")
	}
	return openRegular(filepath.Join(s.filesDir, key))
}

// openImage opens an article image by its address.
func (s *source) openImage(path string) (io.ReadCloser, error) {
	rel, ok := strings.CutPrefix(path, kb.LegacyImagePrefix)
	if !ok || rel == "" || !filepath.IsLocal(rel) {
		return nil, errors.New("not an image address")
	}
	return openRegular(filepath.Join(s.images, filepath.FromSlash(rel)))
}

// openRegular opens a regular file, never a link or a directory.
func openRegular(path string) (io.ReadCloser, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("not a regular file")
	}
	return os.Open(path)
}

func fileSum(open func(string) (io.ReadCloser, error), name string) (string, int64, error) {
	r, err := open(name)
	if err != nil {
		return "", 0, err
	}
	defer func() { _ = r.Close() }()
	h := sha256.New()
	n, err := io.Copy(h, r)
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

// readImages lists every regular file below dir as an article image.
func readImages(dir string) ([]kb.LegacyImage, error) {
	if dir == "" {
		return nil, nil
	}
	var out []kb.LegacyImage
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		if !d.Type().IsRegular() {
			return fmt.Errorf("%s is not a regular file", path)
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return err
		}
		sum, size, err := fileSum(openRegular, path)
		if err != nil {
			return err
		}
		out = append(out, kb.LegacyImage{Path: kb.LegacyImagePrefix + filepath.ToSlash(rel), SHA256: sum, Size: size})
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("article images: %w", err)
	}
	return out, nil
}

// checkImageSums compares the images with a list in sha256sum format
// (`<sha256>  <path below the images directory>`), such as one made on the
// production host: both must list the same files with the same hashes.
func checkImageSums(images []kb.LegacyImage, path string) error {
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("image sums: %w", err)
	}
	defer func() { _ = f.Close() }()
	want := map[string]string{}
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		sum, name, ok := strings.Cut(line, " ")
		name = strings.TrimPrefix(strings.TrimSpace(name), "*")
		name = strings.TrimPrefix(name, "./")
		if !ok || len(sum) != 64 || name == "" {
			return fmt.Errorf("image sums: a line is not `<sha256>  <path>`")
		}
		want[kb.LegacyImagePrefix+name] = strings.ToLower(sum)
	}
	if err := sc.Err(); err != nil {
		return fmt.Errorf("image sums: %w", err)
	}
	var bad []string
	for _, im := range images {
		if w, ok := want[im.Path]; !ok || w != im.SHA256 {
			bad = append(bad, im.Path)
		}
		delete(want, im.Path)
	}
	for p := range want {
		bad = append(bad, p+" (only in the list)")
	}
	if len(bad) > 0 {
		slices.Sort(bad)
		return fmt.Errorf("%w: %d article images differ from the production list:\n%s", kb.ErrImportStop, len(bad), strings.Join(bad, "\n"))
	}
	return nil
}

// readIDs reads one UUID per line ('#' starts a comment).
func readIDs(path string) ([]string, error) {
	if path == "" {
		return nil, nil
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var out []string
	for line := range strings.Lines(string(b)) {
		line, _, _ = strings.Cut(line, "#")
		if line = strings.TrimSpace(line); line != "" {
			out = append(out, strings.ToLower(line))
		}
	}
	return out, nil
}

// now is the clock of the command (tests set it).
var now = time.Now
