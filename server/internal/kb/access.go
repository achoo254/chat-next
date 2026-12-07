package kb

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// Scope is the shelf a document is on, chosen by its owner alone and kept
// apart from whether it is public and from its collection: publishing,
// moving or restoring it never changes it.
type Scope string

// The scopes.
const (
	ScopePersonal Scope = "personal"
	ScopeLibrary  Scope = "library"
)

func (sc Scope) valid() bool { return sc == ScopePersonal || sc == ScopeLibrary }

// Document is a knowledge base document as a reader sees it.
type Document struct {
	ID                 string `json:"id"`
	OwnerID            int64  `json:"owner_id"`
	Scope              Scope  `json:"scope"`
	CollectionID       string `json:"collection_id,omitempty"`
	Title              string `json:"title"`
	Kind               string `json:"kind"`
	Lang               string `json:"lang"`
	TranslationGroupID string `json:"translation_group_id,omitempty"`
	IsPublic           bool   `json:"is_public"`
	Indexable          bool   `json:"indexable"`
	HiddenFromAI       bool   `json:"hidden_from_ai"`
	AuthorName         string `json:"author_name,omitempty"`
	SortOrder          int    `json:"sort_order"`
	// Version is the latest version (0 for a document without one).
	Version   int        `json:"version"`
	Tags      []string   `json:"tags"`
	CreatedAt time.Time  `json:"created_at"`
	UpdatedAt time.Time  `json:"updated_at"`
	DeletedAt *time.Time `json:"deleted_at,omitempty"`
	// File is the ready file of the latest version (a stored file's
	// document); nil for a text document.
	File *FileInfo `json:"file,omitempty"`
	// Origin is human, or the source the owner's machine captured it from
	// (ADR 0043); OriginRef, AIModel and Confidence come with a capture.
	Origin     string     `json:"origin"`
	OriginRef  string     `json:"origin_ref,omitempty"`
	AIModel    string     `json:"ai_model,omitempty"`
	Confidence *float64   `json:"confidence,omitempty"`
	ReviewedAt *time.Time `json:"reviewed_at,omitempty"`
	// Classification is public, normal or confidential (classification.go);
	// ClassificationBy is advisor or owner, "" while it is the default.
	Classification   string `json:"classification"`
	ClassificationBy string `json:"classification_by,omitempty"`
}

// documentColumns are the columns scanDocument reads, from the documents
// row alias d.
const documentColumns = `d.id::text, d.owner_id, d.scope, COALESCE(d.collection_id::text, ''), d.title, d.kind, d.lang,
	COALESCE(d.translation_group_id::text, ''), d.is_public, d.indexable, d.hidden_from_ai, COALESCE(d.author_name, ''),
	d.sort_order, COALESCE((SELECT max(v.version) FROM kb.versions v WHERE v.document_id = d.id), 0),
	ARRAY(SELECT t.tag FROM kb.tags t WHERE t.document_id = d.id ORDER BY t.tag),
	d.created_at, d.updated_at, d.deleted_at,
	(SELECT jsonb_build_object('id', f.id, 'document_id', f.document_id, 'name', f.original_name, 'mime', f.mime,
			'size', f.size, 'sha256', f.sha256, 'created_at', f.created_at, 'pdf_check', f.pdf_check,
			'extraction', (SELECT jsonb_build_object('state', e.state, 'status', e.status, 'missing', to_jsonb(e.missing))
				FROM kb.extractions e WHERE e.file_id = f.id))
		FROM (SELECT v.file_id FROM kb.versions v WHERE v.document_id = d.id ORDER BY v.version DESC LIMIT 1) lv
		JOIN kb.files f ON f.id = lv.file_id AND f.state = 'ready'),
	d.origin, COALESCE(d.origin_ref, ''), COALESCE(d.ai_model, ''), d.confidence::float8, d.reviewed_at,
	d.classification, COALESCE(d.classification_by, '')`

func scanDocument(row pgx.Row) (Document, error) {
	var d Document
	var scope string
	err := row.Scan(&d.ID, &d.OwnerID, &scope, &d.CollectionID, &d.Title, &d.Kind, &d.Lang,
		&d.TranslationGroupID, &d.IsPublic, &d.Indexable, &d.HiddenFromAI, &d.AuthorName,
		&d.SortOrder, &d.Version, &d.Tags, &d.CreatedAt, &d.UpdatedAt, &d.DeletedAt, &d.File,
		&d.Origin, &d.OriginRef, &d.AIModel, &d.Confidence, &d.ReviewedAt,
		&d.Classification, &d.ClassificationBy)
	d.Scope = Scope(scope)
	if d.Tags == nil {
		d.Tags = []string{}
	}
	return d, err
}

func scanDocuments(rows pgx.Rows) ([]Document, error) {
	defer rows.Close()
	out := []Document{}
	for rows.Next() {
		d, err := scanDocument(rows)
		if err != nil {
			return nil, fmt.Errorf("kb: read documents: %w", err)
		}
		out = append(out, d)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("kb: read documents: %w", err)
	}
	return out, nil
}

// readableDocument returns the document id when sc may read it.
func readableDocument(ctx context.Context, tx pgx.Tx, sc scope, id string) (Document, error) {
	id, ok := canonicalUUID(id)
	if !ok {
		return Document{}, ErrNotFound
	}
	d, err := scanDocument(tx.QueryRow(ctx, `SELECT `+documentColumns+` FROM kb.documents d WHERE d.id = $4 AND `+readable("d"), sc.args(id)...))
	if errors.Is(err, pgx.ErrNoRows) {
		return Document{}, ErrNotFound
	}
	if err != nil {
		return Document{}, fmt.Errorf("kb: read document: %w", err)
	}
	return d, nil
}

// trash says what ownDocument accepts.
type trash int

const (
	notTrashed trash = iota
	trashed
)

// ownDocument locks the document id of v for a write (FOR UPDATE). A
// document v may read but does not own is ErrForbidden; one v may not read
// (or of another tenant, or missing) is ErrNotFound, and so is one in or
// out of the trash against want. Writes run only while outsiders are served
// (state chat, no hold), so the read rule is checked with others allowed.
func (s *Service) ownDocument(ctx context.Context, tx pgx.Tx, v Viewer, id string, want trash) (Document, error) {
	id, ok := canonicalUUID(id)
	if !ok {
		return Document{}, ErrNotFound
	}
	var owner int64
	var deleted bool
	err := tx.QueryRow(ctx, `SELECT owner_id, deleted_at IS NOT NULL FROM kb.documents WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
		id, s.tenantID).Scan(&owner, &deleted)
	if errors.Is(err, pgx.ErrNoRows) {
		return Document{}, ErrNotFound
	}
	if err != nil {
		return Document{}, fmt.Errorf("kb: lock document: %w", err)
	}
	if owner != v.UserID {
		if _, err := readableDocument(ctx, tx, scope{tenantID: s.tenantID, viewer: v.UserID, others: true}, id); err != nil {
			return Document{}, err
		}
		return Document{}, ErrForbidden
	}
	if deleted != (want == trashed) {
		return Document{}, ErrNotFound
	}
	d, err := scanDocument(tx.QueryRow(ctx, `SELECT `+documentColumns+` FROM kb.documents d WHERE d.id = $1`, id))
	if err != nil {
		return Document{}, fmt.Errorf("kb: read document: %w", err)
	}
	return d, nil
}

// ownCollection checks that the collection id belongs to v.
func (s *Service) ownCollection(ctx context.Context, tx pgx.Tx, v Viewer, id string) (string, error) {
	id, ok := canonicalUUID(id)
	if !ok {
		return "", ErrNotFound
	}
	var found bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.collections WHERE id = $1 AND tenant_id = $2 AND owner_id = $3)`,
		id, s.tenantID, v.UserID).Scan(&found); err != nil {
		return "", fmt.Errorf("kb: read collection: %w", err)
	}
	if !found {
		return "", ErrNotFound
	}
	return id, nil
}
