package kb

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// Bounds of what a writer sends.
const (
	MaxTitleChars    = 200
	MaxMarkdownChars = 200_000
	MaxSummaryChars  = 500
	MaxTags          = 32
	MaxTagChars      = 64
)

// writableKinds are the kinds a user creates; the others come from the
// import.
var writableKinds = []string{"note", "process"}

func checkTitle(title string) (string, error) {
	title = strings.TrimSpace(title)
	if !utf8.ValidString(title) || utf8.RuneCountInString(title) > MaxTitleChars {
		return "", invalid("title must be valid text of at most %d characters", MaxTitleChars)
	}
	return title, nil
}

func checkMarkdown(markdown string) error {
	if !utf8.ValidString(markdown) || utf8.RuneCountInString(markdown) > MaxMarkdownChars {
		return invalid("markdown must be valid text of at most %d characters", MaxMarkdownChars)
	}
	return nil
}

func contentHash(markdown string) string {
	h := sha256.Sum256([]byte(markdown))
	return hex.EncodeToString(h[:])
}

// NewDocument is a document to create, with its version 1.
type NewDocument struct {
	Title    string `json:"title"`
	Markdown string `json:"markdown"`
	// Kind is note or process.
	Kind string `json:"kind"`
	// Lang is vi or en.
	Lang string `json:"lang"`
	// Scope defaults to personal.
	Scope Scope `json:"scope"`
	// Tags are kept as SetTags keeps them.
	Tags []string `json:"tags,omitempty"`
}

// CreateDocument creates a private document of v with its version 1.
func (s *Service) CreateDocument(ctx context.Context, v Viewer, in NewDocument, opID string) (Document, error) {
	return s.createDocument(ctx, v, in, opID, false)
}

// createDocument is CreateDocument; for ai, version 1 is AI-made and the
// new document must be one AI may read.
func (s *Service) createDocument(ctx context.Context, v Viewer, in NewDocument, opID string, ai bool) (Document, error) {
	title, err := checkTitle(in.Title)
	if err != nil {
		return Document{}, err
	}
	if err := checkMarkdown(in.Markdown); err != nil {
		return Document{}, err
	}
	if !slices.Contains(writableKinds, in.Kind) {
		return Document{}, invalid("kind must be note or process")
	}
	if in.Lang != "vi" && in.Lang != "en" {
		return Document{}, invalid("lang must be vi or en")
	}
	if in.Scope == "" {
		in.Scope = ScopePersonal
	}
	if !in.Scope.valid() {
		return Document{}, invalid("scope must be personal or library")
	}
	checked := in
	checked.Title = title
	if checked.Tags, err = normalizeTags(in.Tags); err != nil {
		return Document{}, err
	}
	via := viaEditor
	if ai {
		via = viaAI
		if err := refuseSecrets(title, in.Markdown); err != nil {
			return Document{}, err
		}
	}
	return writeOnce(ctx, s, v, opID, "create_document", in, func(tx pgx.Tx) (Document, error) {
		d, err := s.insertDocument(ctx, tx, v, checked, via, "")
		if err == nil && ai {
			err = s.aiWritten(ctx, tx, d.ID)
		}
		return d, err
	})
}

// The ways a version is written that this package chooses itself.
const (
	viaEditor = "editor"
	// viaAI is a version written through the AI tools; it is AI-made.
	viaAI = "api"
)

// insertDocument writes a checked new document of v with its version 1 and
// its normalized tags, written via via, in collection: one of v's system
// collections (memory, «AI ghi») this package chose, or "" for none.
func (s *Service) insertDocument(ctx context.Context, tx pgx.Tx, v Viewer, in NewDocument, via, collection string) (Document, error) {
	id := newUUID()
	now := s.now()
	if _, err := tx.Exec(ctx, `
		INSERT INTO kb.documents (id, tenant_id, owner_id, scope, collection_id, title, kind, lang, created_at, updated_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
		id, s.tenantID, v.UserID, string(in.Scope), nullIfEmpty(collection), in.Title, in.Kind, in.Lang, now); err != nil {
		return Document{}, fmt.Errorf("kb: create document: %w", err)
	}
	if err := insertTags(ctx, tx, id, in.Tags); err != nil {
		return Document{}, err
	}
	if err := insertVersion(ctx, tx, id, 1, in.Title, in.Markdown, v.UserID, via, "", 0, now); err != nil {
		return Document{}, err
	}
	if err := s.rebuildLinks(ctx, tx, id, v.UserID, in.Lang, in.Markdown); err != nil {
		return Document{}, err
	}
	if err := s.reindex(ctx, tx, id); err != nil {
		return Document{}, err
	}
	return s.reload(ctx, tx, id)
}

// insertVersion writes a version; one written via viaAI is marked AI-made.
func insertVersion(ctx context.Context, tx pgx.Tx, docID string, version int, title, markdown string, author int64, via, summary string, restoredFrom int, now time.Time) error {
	var sum, from any
	if summary != "" {
		sum = summary
	}
	if restoredFrom > 0 {
		from = restoredFrom
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO kb.versions (id, document_id, version, title, markdown, author_id, via, ai_made, summary, restored_from, content_hash, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
		newUUID(), docID, version, title, markdown, author, via, via == viaAI, sum, from, contentHash(markdown), now); err != nil {
		return fmt.Errorf("kb: write version: %w", err)
	}
	return nil
}

// reload reads a document inside a write transaction (the writer owns it).
func (s *Service) reload(ctx context.Context, tx pgx.Tx, id string) (Document, error) {
	d, err := scanDocument(tx.QueryRow(ctx, `SELECT `+documentColumns+` FROM kb.documents d WHERE d.id = $1 AND d.tenant_id = $2`, id, s.tenantID))
	if err != nil {
		return Document{}, fmt.Errorf("kb: read document: %w", err)
	}
	return d, nil
}

// DocumentContent is a document with the Markdown of its latest version.
type DocumentContent struct {
	Document
	Markdown string `json:"markdown"`
	// Sources are the chat messages the viewer saved it from (empty for
	// anyone but the owner, who alone saves into it).
	Sources []ChatSource `json:"sources"`
}

// ChatSource is a chat message a document was saved from. The message may
// be gone, or out of the saver's reach, since.
type ChatSource struct {
	ChatID  int64     `json:"chat_id"`
	Seq     int64     `json:"seq"`
	SavedAt time.Time `json:"saved_at"`
}

// GetDocument returns a document v may read, with its latest text.
func (s *Service) GetDocument(ctx context.Context, v Viewer, id string) (DocumentContent, error) {
	var out DocumentContent
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		d, err := readableDocument(ctx, tx, sc, id)
		if err != nil {
			return err
		}
		out.Document = d
		if out.Sources, err = chatSources(ctx, tx, d.ID, sc.viewer); err != nil {
			return err
		}
		if d.Version == 0 {
			return nil
		}
		var markdown *string
		if err := tx.QueryRow(ctx, `SELECT markdown FROM kb.versions WHERE document_id = $1 AND version = $2`, d.ID, d.Version).Scan(&markdown); err != nil {
			return fmt.Errorf("kb: read version: %w", err)
		}
		if markdown != nil {
			out.Markdown = *markdown
		}
		return nil
	})
	return out, err
}

// chatSources returns the messages viewer saved document docID from, the
// oldest first.
func chatSources(ctx context.Context, tx pgx.Tx, docID string, viewer int64) ([]ChatSource, error) {
	out := []ChatSource{}
	if viewer <= 0 {
		return out, nil
	}
	rows, err := tx.Query(ctx, `SELECT chat_id, seq, saved_at FROM kb.chat_sources WHERE document_id = $1 AND user_id = $2
		ORDER BY saved_at, id`, docID, viewer)
	if err != nil {
		return nil, fmt.Errorf("kb: read sources: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var c ChatSource
		if err := rows.Scan(&c.ChatID, &c.Seq, &c.SavedAt); err != nil {
			return nil, fmt.Errorf("kb: read sources: %w", err)
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("kb: read sources: %w", err)
	}
	return out, nil
}

// ListMyDocuments returns v's own documents outside the trash, of one scope
// (empty: both), in collection and sort order.
func (s *Service) ListMyDocuments(ctx context.Context, v Viewer, sc Scope) ([]Document, error) {
	if sc != "" && !sc.valid() {
		return nil, invalid("scope must be personal or library")
	}
	if v.guest() {
		return nil, ErrForbidden
	}
	var out []Document
	err := s.read(ctx, v, func(tx pgx.Tx, rs scope) error {
		rows, err := tx.Query(ctx, `SELECT `+documentColumns+` FROM kb.documents d
			WHERE `+readable("d")+` AND d.owner_id = $2 AND ($4 = '' OR d.scope = $4)
			ORDER BY d.collection_id NULLS FIRST, d.sort_order, d.created_at, d.id`, rs.args(string(sc))...)
		if err != nil {
			return fmt.Errorf("kb: list documents: %w", err)
		}
		out, err = scanDocuments(rows)
		return err
	})
	return out, err
}

// Edit is a change of a document's text made from BaseVersion.
type Edit struct {
	// BaseVersion is the version the writer's copy started from; any other
	// latest version makes the edit a ConflictError and nothing is written.
	BaseVersion int    `json:"base_version"`
	Title       string `json:"title"`
	Markdown    string `json:"markdown"`
	Summary     string `json:"summary"`
}

// EditDocument writes a new version of v's document. Sending what is
// already stored writes nothing and returns the document as it is. A new
// version of a shared document is logged (recordSharedEdit).
func (s *Service) EditDocument(ctx context.Context, v Viewer, id string, e Edit, opID string) (Document, error) {
	return s.editDocument(ctx, v, id, e, opID, false)
}

// editDocument is EditDocument; for ai, the document must be one AI may
// touch, a Markdown note or process, not shared (aiEditable) and not a
// memory topic, the version is AI-made, and a secret in a new title or in
// the text added to the current version (AddedText) is refused.
func (s *Service) editDocument(ctx context.Context, v Viewer, id string, e Edit, opID string, ai bool) (Document, error) {
	title, err := checkTitle(e.Title)
	if err != nil {
		return Document{}, err
	}
	if err := checkMarkdown(e.Markdown); err != nil {
		return Document{}, err
	}
	if utf8.RuneCountInString(e.Summary) > MaxSummaryChars || !utf8.ValidString(e.Summary) {
		return Document{}, invalid("summary must be valid text of at most %d characters", MaxSummaryChars)
	}
	if e.BaseVersion < 0 {
		return Document{}, invalid("base version must not be negative")
	}
	req := struct {
		ID string `json:"id"`
		Edit
	}{id, e}
	via := viaEditor
	if ai {
		via = viaAI
	}
	return writeOnceLogged(ctx, s, v, opID, "edit_document", req, func(tx pgx.Tx, rec *recorder) (Document, error) {
		d, err := s.ownDocument(ctx, tx, v, id, notTrashed)
		if err != nil {
			return Document{}, err
		}
		if ai {
			if err := s.aiEditable(ctx, tx, d); err != nil {
				return Document{}, err
			}
			if err := s.aiOutsideMemory(ctx, tx, d.ID); err != nil {
				return Document{}, err
			}
			if err := s.refuseAddedSecrets(ctx, tx, d, title, e.Markdown); err != nil {
				return Document{}, err
			}
		}
		out, err := s.newVersion(ctx, tx, v, d, e.BaseVersion, title, e.Markdown, via, strings.TrimSpace(e.Summary), 0)
		if err != nil {
			return Document{}, err
		}
		return out, s.recordSharedEdit(ctx, tx, rec, d, out)
	})
}

// refuseAddedSecrets refuses (ErrSecret) an AI edit of d that sets a title
// or adds text holding a secret; what d's latest version already holds is
// not checked again.
func (s *Service) refuseAddedSecrets(ctx context.Context, tx pgx.Tx, d Document, title, markdown string) error {
	var current *string
	err := tx.QueryRow(ctx, `SELECT markdown FROM kb.versions WHERE document_id = $1 AND version = $2`, d.ID, d.Version).Scan(&current)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("kb: read version: %w", err)
	}
	before := ""
	if current != nil {
		before = *current
	}
	newTitle := ""
	if title != d.Title {
		newTitle = title
	}
	return refuseSecrets(newTitle, AddedText(before, markdown))
}

// newVersion adds version base+1 to d (locked by the caller) unless the
// latest version is not base.
func (s *Service) newVersion(ctx context.Context, tx pgx.Tx, v Viewer, d Document, base int, title, markdown, via, summary string, restoredFrom int) (Document, error) {
	if d.Version != base {
		return Document{}, &ConflictError{Current: d.Version}
	}
	if via != "restore" && d.Version > 0 && title == d.Title {
		var same bool
		if err := tx.QueryRow(ctx, `SELECT markdown IS NOT DISTINCT FROM $3 FROM kb.versions WHERE document_id = $1 AND version = $2`,
			d.ID, d.Version, markdown).Scan(&same); err != nil {
			return Document{}, fmt.Errorf("kb: read version: %w", err)
		}
		if same {
			return d, nil
		}
	}
	now := s.now()
	if err := insertVersion(ctx, tx, d.ID, d.Version+1, title, markdown, v.UserID, via, summary, restoredFrom, now); err != nil {
		return Document{}, err
	}
	// An AI-made version is new text the owner has not looked at: it is unreviewed again.
	if _, err := tx.Exec(ctx, `UPDATE kb.documents SET title = $2, updated_at = $3, reviewed_at = CASE WHEN $4 THEN NULL ELSE reviewed_at END WHERE id = $1`,
		d.ID, title, now, via == viaAI); err != nil {
		return Document{}, fmt.Errorf("kb: update document: %w", err)
	}
	if err := s.rebuildLinks(ctx, tx, d.ID, d.OwnerID, d.Lang, markdown); err != nil {
		return Document{}, err
	}
	if err := s.reindex(ctx, tx, d.ID); err != nil {
		return Document{}, err
	}
	return s.reload(ctx, tx, d.ID)
}

// SetScope moves v's document to the other shelf (personal or library);
// the only way its scope ever changes.
func (s *Service) SetScope(ctx context.Context, v Viewer, id string, sc Scope, opID string) (Document, error) {
	if !sc.valid() {
		return Document{}, invalid("scope must be personal or library")
	}
	req := struct {
		ID    string `json:"id"`
		Scope Scope  `json:"scope"`
	}{id, sc}
	return writeOnce(ctx, s, v, opID, "set_scope", req, func(tx pgx.Tx) (Document, error) {
		d, err := s.ownDocument(ctx, tx, v, id, notTrashed)
		if err != nil {
			return Document{}, err
		}
		if _, err := tx.Exec(ctx, `UPDATE kb.documents SET scope = $2, updated_at = $3 WHERE id = $1`, d.ID, string(sc), s.now()); err != nil {
			return Document{}, fmt.Errorf("kb: set scope: %w", err)
		}
		return s.reload(ctx, tx, d.ID)
	})
}

// normalizeTags trims, drops empty and repeated (case aside) tags and
// checks the bounds. A topic path keeps its "/" with the spaces around
// each segment trimmed and empty segments dropped ("Hạ tầng / Ceph/" is
// "Hạ tầng/Ceph").
func normalizeTags(tags []string) ([]string, error) {
	out := []string{}
	seen := map[string]bool{}
	for _, t := range tags {
		t = normalizeTagPath(t)
		if t == "" {
			continue
		}
		if !utf8.ValidString(t) || utf8.RuneCountInString(t) > MaxTagChars {
			return nil, invalid("a tag must be valid text of at most %d characters", MaxTagChars)
		}
		key := strings.ToLower(t)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, t)
	}
	if len(out) > MaxTags {
		return nil, invalid("at most %d tags", MaxTags)
	}
	slices.Sort(out)
	return out, nil
}

// normalizeTagPath collapses whitespace in tag and trims each of its "/"
// segments, leaving out the empty ones.
func normalizeTagPath(tag string) string {
	var segments []string
	for _, seg := range strings.Split(tag, "/") {
		if seg = strings.Join(strings.Fields(seg), " "); seg != "" {
			segments = append(segments, seg)
		}
	}
	return strings.Join(segments, "/")
}

// TagOf is name as a tag: whitespace collapsed and cut to MaxTagChars
// (the rule the removal of collections turned their names into tags by);
// "" when nothing is left.
func TagOf(name string) string {
	t := []rune(strings.Join(strings.Fields(name), " "))
	if len(t) > MaxTagChars {
		t = t[:MaxTagChars]
	}
	return strings.TrimSpace(string(t))
}

// insertTags adds the normalized tags of document id.
func insertTags(ctx context.Context, tx pgx.Tx, id string, tags []string) error {
	if len(tags) == 0 {
		return nil
	}
	if _, err := tx.Exec(ctx, `INSERT INTO kb.tags (document_id, tag) SELECT $1, unnest($2::text[])`, id, tags); err != nil {
		return fmt.Errorf("kb: tags: %w", err)
	}
	return nil
}

// SetTags replaces the tags of v's document.
func (s *Service) SetTags(ctx context.Context, v Viewer, id string, tags []string, opID string) (Document, error) {
	return s.setTags(ctx, v, id, tags, opID, false)
}

// setTags is SetTags; for ai, the document must be one AI may touch, not
// shared, and not a memory topic.
func (s *Service) setTags(ctx context.Context, v Viewer, id string, tags []string, opID string, ai bool) (Document, error) {
	clean, err := normalizeTags(tags)
	if err != nil {
		return Document{}, err
	}
	req := struct {
		ID   string   `json:"id"`
		Tags []string `json:"tags"`
	}{id, clean}
	return writeOnce(ctx, s, v, opID, "set_tags", req, func(tx pgx.Tx) (Document, error) {
		d, err := s.ownDocument(ctx, tx, v, id, notTrashed)
		if err != nil {
			return Document{}, err
		}
		if ai {
			if err := s.aiChangeable(ctx, tx, d); err != nil {
				return Document{}, err
			}
			if err := s.aiOutsideMemory(ctx, tx, d.ID); err != nil {
				return Document{}, err
			}
		}
		if _, err := tx.Exec(ctx, `DELETE FROM kb.tags WHERE document_id = $1`, d.ID); err != nil {
			return Document{}, fmt.Errorf("kb: set tags: %w", err)
		}
		if err := insertTags(ctx, tx, d.ID, clean); err != nil {
			return Document{}, err
		}
		if _, err := tx.Exec(ctx, `UPDATE kb.documents SET updated_at = $2 WHERE id = $1`, d.ID, s.now()); err != nil {
			return Document{}, fmt.Errorf("kb: set tags: %w", err)
		}
		if err := s.reindex(ctx, tx, d.ID); err != nil {
			return Document{}, err
		}
		return s.reload(ctx, tx, d.ID)
	})
}
