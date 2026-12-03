package kb

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
)

// What the share site (kb.hoandat.com) reads: only what is shared, as a
// guest sees it, while the switch serves outsiders. A document opened by a
// secret link is not public for it: /d/<uuid> stays closed, and nothing of
// its collection, backlinks, older versions or linked documents comes along.

// SharedDocument is a shared document as an outsider sees it: a public
// document shows its latest version; a secret link shows the latest version
// written by a person (a version made by AI is not shown by a link until its
// owner writes one).
type SharedDocument struct {
	ID         string    `json:"id"`
	Title      string    `json:"title"`
	Kind       string    `json:"kind"`
	Lang       string    `json:"lang"`
	AuthorName string    `json:"author_name,omitempty"`
	IsPublic   bool      `json:"is_public"`
	Indexable  bool      `json:"indexable"`
	Version    int       `json:"version"`
	Markdown   string    `json:"markdown"`
	UpdatedAt  time.Time `json:"updated_at"`
	// File is the stored file of that version (nil for a text document).
	File *FileInfo `json:"file,omitempty"`
	// ByLink: opened by a secret link (never listed, never indexed).
	ByLink bool `json:"by_link"`
	// PublicLinks are the [[ ]] titles written in it whose target is public,
	// with the target's id; any other link shows as its label only.
	PublicLinks map[string]string `json:"public_links"`
	// Translations are the other public documents of its translation
	// group, by language (empty when opened by a secret link).
	Translations map[string]string `json:"translations"`
	// LinkID is the secret link it was opened by (empty for /d/): what a
	// file ticket of the page names, never the token.
	LinkID string `json:"-"`
	// Text is the text extracted from File, once its extraction is done, cut
	// at SharedTextLimit characters (TextCut); TextStatus says how complete
	// the extraction is (empty until then).
	Text       string `json:"text,omitempty"`
	TextCut    bool   `json:"text_cut,omitempty"`
	TextStatus string `json:"text_status,omitempty"`
	// Images are the stored images its Markdown uses: address as written
	// to file id.
	Images map[string]string `json:"images"`
}

// Grant is what let an outsider open a document: its id, the secret link
// (empty when public) and the version they were shown. A file of the page
// opens only while the same grant holds and that version is still the one
// shown.
func (d SharedDocument) Grant() Grant {
	return Grant{DocumentID: d.ID, LinkID: d.LinkID, Version: d.Version}
}

// SharedTextLimit is how much of a file's extracted text a share page
// shows: the rest is in the download.
const SharedTextLimit = 200_000

// IsShareToken reports whether token has the shape of a share token, old
// (32 characters) or new (43); anything else is refused before the
// database is asked.
func IsShareToken(token string) bool { return tokenShape.MatchString(token) }

// sharedColumns read a SharedDocument from documents row d and its version v.
const sharedColumns = `d.id::text, coalesce(v.title, d.title), d.kind, d.lang, coalesce(d.author_name, ''), d.is_public, d.indexable,
	v.version, coalesce(v.markdown, ''), v.created_at,
	(SELECT jsonb_build_object('id', f.id, 'document_id', f.document_id, 'name', f.original_name, 'mime', f.mime,
		'size', f.size, 'sha256', f.sha256, 'created_at', f.created_at, 'pdf_check', f.pdf_check)
		FROM kb.files f WHERE f.id = v.file_id AND f.state = 'ready')`

// publicVersion picks the latest version, the one a public document shows:
// the owner published it after a preview of that content, and AI cannot
// change a document while it is public (ai_tools.go). Many documents of the
// old site were written by its AI routine and public as they are.
const publicVersion = `JOIN LATERAL (SELECT * FROM kb.versions x WHERE x.document_id = d.id
	ORDER BY x.version DESC LIMIT 1) v ON true`

// linkVersion picks the latest version written by a person, the one a
// secret link shows.
const linkVersion = `JOIN LATERAL (SELECT * FROM kb.versions x WHERE x.document_id = d.id AND NOT x.ai_made
	ORDER BY x.version DESC LIMIT 1) v ON true`

// sharedVersion is the version a share shows: public (no link) or by link.
func sharedVersion(byLink bool) string {
	if byLink {
		return linkVersion
	}
	return publicVersion
}

// liveOwner is the read rule for outsiders without the public condition:
// in the tenant, not in the trash, its owner's account not being deleted.
const liveOwner = `d.tenant_id = $1 AND d.deleted_at IS NULL
	AND EXISTS (SELECT 1 FROM public.users o WHERE o.id = d.owner_id AND o.deletion_requested_at IS NULL AND o.deleted_at IS NULL)`

// scanShared reads sharedColumns, the link id, then extra.
func scanShared(row pgx.Row, extra ...any) (SharedDocument, error) {
	var d SharedDocument
	err := row.Scan(append([]any{&d.ID, &d.Title, &d.Kind, &d.Lang, &d.AuthorName, &d.IsPublic, &d.Indexable,
		&d.Version, &d.Markdown, &d.UpdatedAt, &d.File, &d.LinkID}, extra...)...)
	return d, err
}

// PublicDocument returns the public document id for the share site.
func (s *Service) PublicDocument(ctx context.Context, id string) (SharedDocument, error) {
	id, ok := canonicalUUID(id)
	if !ok {
		return SharedDocument{}, ErrNotFound
	}
	// $3 (the time) is unused here but keeps one query shape.
	return s.shared(ctx, false, `d.id = $2 AND d.is_public AND $3::timestamptz IS NOT NULL AND `+liveOwner, id, `''`)
}

// SharedByToken returns the document a live secret link opens. A wrong,
// expired or revoked token, or a document gone private in the meantime,
// is ErrNotFound alike: nothing tells whether it existed.
func (s *Service) SharedByToken(ctx context.Context, token string) (SharedDocument, error) {
	if !IsShareToken(token) {
		return SharedDocument{}, ErrNotFound
	}
	d, err := s.shared(ctx, true, `EXISTS (SELECT 1 FROM kb.share_links l WHERE l.document_id = d.id AND l.token_hash = $2
		AND `+liveLink+`) AND `+liveOwner, tokenHash(token),
		`(SELECT l.id::text FROM kb.share_links l WHERE l.document_id = d.id AND l.token_hash = $2)`)
	d.ByLink = err == nil
	d.Translations = map[string]string{}
	return d, err
}

// liveLink is a link row l that opens now ($3 the time).
const liveLink = `l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > $3)`

// shared reads the document where (on d; $1 tenant, $2 arg, $3 the time)
// selects; byLink says a secret link opened it (sharedVersion); linkCol is
// the id of that link (” for none).
func (s *Service) shared(ctx context.Context, byLink bool, where, arg, linkCol string) (SharedDocument, error) {
	var out SharedDocument
	err := s.read(ctx, Guest, func(tx pgx.Tx, sc scope) error {
		var text, status *string
		var cut bool
		d, err := scanShared(tx.QueryRow(ctx, `SELECT `+sharedColumns+`, `+linkCol+`, left(e.text, `+strconv.Itoa(SharedTextLimit)+`),
			coalesce(char_length(e.text) > `+strconv.Itoa(SharedTextLimit)+`, false), e.status
			FROM kb.documents d `+sharedVersion(byLink)+`
			LEFT JOIN kb.extractions e ON e.file_id = v.file_id AND e.state = 'done'
			WHERE `+where, sc.tenantID, arg, s.now()), &text, &cut, &status)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("kb: read shared document: %w", err)
		}
		if text != nil {
			d.Text, d.TextCut = *text, cut
		}
		if status != nil {
			d.TextStatus = *status
		}
		if d.Images, err = articleImages(ctx, tx, d.ID); err != nil {
			return err
		}
		if d.PublicLinks, err = publicLinks(ctx, tx, sc.tenantID, d.ID); err != nil {
			return err
		}
		if d.Translations, err = publicTranslations(ctx, tx, sc.tenantID, d.ID); err != nil {
			return err
		}
		out = d
		return nil
	})
	return out, err
}

// publicLinks maps the [[ ]] titles written in document id to their
// targets that are public now.
func publicLinks(ctx context.Context, tx pgx.Tx, tenantID, id string) (map[string]string, error) {
	rows, err := tx.Query(ctx, `SELECT l.target_title, d.id::text FROM kb.links l JOIN kb.documents d ON d.id = l.target_id
		WHERE l.source_id = $2 AND l.kind = 'wikilink' AND d.is_public AND `+liveOwner, tenantID, id)
	if err != nil {
		return nil, fmt.Errorf("kb: read links: %w", err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var title, target string
		if err := rows.Scan(&title, &target); err != nil {
			return nil, fmt.Errorf("kb: read links: %w", err)
		}
		out[title] = target
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("kb: read links: %w", err)
	}
	return out, nil
}

// publicTranslations maps the languages of the other public documents of
// document id's translation group to their ids.
func publicTranslations(ctx context.Context, tx pgx.Tx, tenantID, id string) (map[string]string, error) {
	rows, err := tx.Query(ctx, `SELECT d.lang, d.id::text FROM kb.documents d JOIN kb.documents s ON s.id = $2
		WHERE s.translation_group_id IS NOT NULL AND d.translation_group_id = s.translation_group_id AND d.id <> s.id
		AND d.is_public AND `+liveOwner+` ORDER BY d.created_at`, tenantID, id)
	if err != nil {
		return nil, fmt.Errorf("kb: read translations: %w", err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var lang, other string
		if err := rows.Scan(&lang, &other); err != nil {
			return nil, fmt.Errorf("kb: read translations: %w", err)
		}
		if _, seen := out[lang]; !seen {
			out[lang] = other
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("kb: read translations: %w", err)
	}
	return out, nil
}

// SitemapEntry is a public document search engines may list.
type SitemapEntry struct {
	ID        string
	Lang      string
	UpdatedAt time.Time
}

// Sitemap lists the public, indexable documents (at most limit).
func (s *Service) Sitemap(ctx context.Context, limit int) ([]SitemapEntry, error) {
	var out []SitemapEntry
	err := s.read(ctx, Guest, func(tx pgx.Tx, sc scope) error {
		rows, err := tx.Query(ctx, `SELECT d.id::text, d.lang, d.updated_at FROM kb.documents d
			WHERE d.is_public AND d.indexable AND `+liveOwner+` ORDER BY d.updated_at DESC, d.id LIMIT $2`, sc.tenantID, limit)
		if err != nil {
			return fmt.Errorf("kb: sitemap: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var e SitemapEntry
			if err := rows.Scan(&e.ID, &e.Lang, &e.UpdatedAt); err != nil {
				return fmt.Errorf("kb: sitemap: %w", err)
			}
			out = append(out, e)
		}
		return rows.Err()
	})
	return out, err
}
