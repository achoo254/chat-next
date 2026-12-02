package kb

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// The knowledge base as the user's own AI reads and changes it (the chat's
// MCP tools). Every method here is a gate like ForAI: what AI may not read
// is out of reach, and a write touches only what AI may read before and
// after it. AI never deletes for good, shares, or shows a document again.

// ErrShared refuses an AI edit of a document others can read (public, or
// with a live share link): only its owner changes shared text, in the app.
var ErrShared = errors.New("kb: the document is shared; only its owner changes it, in the app")

// memoryWithheld is the condition, on the documents row alias d, that its
// owner's memory settings keep it from AI: a memory topic while the memory
// is paused, or one tagged sensitive while sensitive topics are off.
func memoryWithheld(d string) string {
	return `EXISTS (SELECT 1 FROM kb.collections mc
		LEFT JOIN kb.memory_settings ms ON ms.user_id = mc.owner_id
		WHERE mc.id = ` + d + `.collection_id AND mc.purpose = '` + memoryPurpose + `'
			AND (coalesce(ms.paused, false) OR (NOT coalesce(ms.sensitive, false)
				AND EXISTS (SELECT 1 FROM kb.tags st WHERE st.document_id = ` + d + `.id AND lower(st.tag) = '` + sensitiveTag + `'))))`
}

// aiVisible is the condition, on the documents row alias d, that AI may
// read it: not hidden from AI and not withheld by the memory settings.
func aiVisible(d string) string {
	return `NOT kb.ai_hidden(` + d + `.id) AND NOT ` + memoryWithheld(d)
}

// aiTouchable refuses, inside a write, a document AI may not read: as
// ErrNotFound, so nothing tells a hidden document from a missing one.
func (s *Service) aiTouchable(ctx context.Context, tx pgx.Tx, id string) error {
	var visible bool
	err := tx.QueryRow(ctx, `SELECT `+aiVisible("d")+` FROM kb.documents d WHERE d.id = $1 AND d.tenant_id = $2`, id, s.tenantID).Scan(&visible)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !visible) {
		return ErrNotFound
	}
	if err != nil {
		return fmt.Errorf("kb: AI visibility: %w", err)
	}
	return nil
}

// aiEditable refuses an AI edit of d (locked by the caller): one AI may not
// read, one that is not a Markdown note or process, or one that is shared.
// The check runs in the edit's own transaction under the document's lock.
func (s *Service) aiEditable(ctx context.Context, tx pgx.Tx, d Document) error {
	if err := s.aiTouchable(ctx, tx, d.ID); err != nil {
		return err
	}
	if !slices.Contains(writableKinds, d.Kind) {
		return invalid("only Markdown notes and processes are edited by AI; this is a %s document", d.Kind)
	}
	shared, err := s.isShared(ctx, tx, d)
	if err != nil {
		return err
	}
	if shared {
		return ErrShared
	}
	return nil
}

// readForAI is read for AI: under the hold, or before the privacy log is
// applied, AI reads nothing.
func (s *Service) readForAI(ctx context.Context, v Viewer, path AIPath, fn func(tx pgx.Tx, sc scope) error) error {
	if !path.valid() {
		return invalid("unknown AI path %q", path)
	}
	if v.guest() {
		return ErrForbidden
	}
	return s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		if !sc.others {
			return fmt.Errorf("%w: AI is off", ErrClosed)
		}
		return fn(tx, sc)
	})
}

// Bounds of a list for AI.
const (
	AIListDefault = 20
	AIListMax     = 50
)

// AIListFilter picks v's own documents for AI; every set field narrows it.
type AIListFilter struct {
	CollectionID string
	Tag          string
	Kind         string
	Scope        Scope
	// UpdatedAfter and UpdatedBefore bound the last change (zero: open).
	UpdatedAfter  time.Time
	UpdatedBefore time.Time
	// InTrash lists the documents in the trash instead of the others.
	InTrash bool
	Limit   int
	Offset  int
}

// AIList is one page of documents; NextOffset is 0 on the last page.
type AIList struct {
	Documents  []Document `json:"documents"`
	NextOffset int        `json:"next_offset"`
}

// ListForAI returns v's own documents AI may read that match f, the latest
// change first (in the trash: the latest trashed first).
func (s *Service) ListForAI(ctx context.Context, v Viewer, path AIPath, f AIListFilter) (AIList, error) {
	if f.Limit <= 0 {
		f.Limit = AIListDefault
	}
	f.Limit = min(f.Limit, AIListMax)
	if f.Offset < 0 || f.Offset > MaxSearchOffset {
		return AIList{}, invalid("offset must be 0 to %d", MaxSearchOffset)
	}
	if f.Scope != "" && !f.Scope.valid() {
		return AIList{}, invalid("scope must be personal or library")
	}
	if f.CollectionID != "" {
		id, ok := canonicalUUID(f.CollectionID)
		if !ok {
			return AIList{}, invalid("collection must be a collection id")
		}
		f.CollectionID = id
	}
	out := AIList{Documents: []Document{}}
	err := s.readForAI(ctx, v, path, func(tx pgx.Tx, sc scope) error {
		args := []any{sc.tenantID, sc.viewer}
		arg := func(x any) string {
			args = append(args, x)
			return "$" + strconv.Itoa(len(args))
		}
		where := []string{"d.tenant_id = $1", "d.owner_id = $2", aiVisible("d")}
		order := "d.updated_at DESC, d.id"
		if f.InTrash {
			where = append(where, "d.deleted_at IS NOT NULL")
			order = "d.deleted_at DESC, d.id"
		} else {
			where = append(where, "d.deleted_at IS NULL")
		}
		if f.CollectionID != "" {
			where = append(where, "d.collection_id = "+arg(f.CollectionID)+"::uuid")
		}
		if f.Tag != "" {
			where = append(where, "EXISTS (SELECT 1 FROM kb.tags t WHERE t.document_id = d.id AND lower(t.tag) = lower("+arg(f.Tag)+"))")
		}
		if f.Kind != "" {
			where = append(where, "d.kind = "+arg(f.Kind))
		}
		if f.Scope != "" {
			where = append(where, "d.scope = "+arg(string(f.Scope)))
		}
		if !f.UpdatedAfter.IsZero() {
			where = append(where, "d.updated_at >= "+arg(f.UpdatedAfter))
		}
		if !f.UpdatedBefore.IsZero() {
			where = append(where, "d.updated_at < "+arg(f.UpdatedBefore))
		}
		rows, err := tx.Query(ctx, `SELECT `+documentColumns+` FROM kb.documents d WHERE `+strings.Join(where, " AND ")+
			` ORDER BY `+order+` LIMIT `+arg(f.Limit+1)+` OFFSET `+arg(f.Offset), args...)
		if err != nil {
			return fmt.Errorf("kb: list for AI: %w", err)
		}
		docs, err := scanDocuments(rows)
		if err != nil {
			return err
		}
		if len(docs) > f.Limit {
			docs, out.NextOffset = docs[:f.Limit], f.Offset+f.Limit
		}
		out.Documents = docs
		return nil
	})
	return out, err
}

// AICollection is a collection AI may see, with what AI may read in it.
type AICollection struct {
	Collection
	// Documents counts the documents AI may read in it (not those below).
	Documents int `json:"documents"`
	// LatestAt is the latest change of one of them (nil: none).
	LatestAt *time.Time `json:"latest_at,omitempty"`
}

// CollectionsForAI returns v's collections that are not hidden from AI (by
// themselves or one above), in tree and sort order; the memory collection
// is left out while the memory is paused.
func (s *Service) CollectionsForAI(ctx context.Context, v Viewer, path AIPath) ([]AICollection, error) {
	out := []AICollection{}
	err := s.readForAI(ctx, v, path, func(tx pgx.Tx, sc scope) error {
		rows, err := tx.Query(ctx, `SELECT `+collectionColumns+`,
				(SELECT count(*) FROM kb.documents d WHERE d.collection_id = c.id AND d.deleted_at IS NULL AND `+aiVisible("d")+`),
				(SELECT max(d.updated_at) FROM kb.documents d WHERE d.collection_id = c.id AND d.deleted_at IS NULL AND `+aiVisible("d")+`)
			FROM kb.collections c
			WHERE c.tenant_id = $1 AND c.owner_id = $2 AND NOT kb.collection_ai_hidden(c.id)
				AND NOT (c.purpose IS NOT DISTINCT FROM '`+memoryPurpose+`'
					AND coalesce((SELECT ms.paused FROM kb.memory_settings ms WHERE ms.user_id = $2), false))
			ORDER BY c.parent_id NULLS FIRST, c.sort_order, c.created_at, c.id`, sc.tenantID, sc.viewer)
		if err != nil {
			return fmt.Errorf("kb: collections for AI: %w", err)
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (AICollection, error) {
			var c AICollection
			err := r.Scan(&c.ID, &c.ParentID, &c.Name, &c.SortOrder, &c.HiddenFromAI, &c.Purpose, &c.CreatedAt, &c.UpdatedAt,
				&c.Documents, &c.LatestAt)
			return c, err
		})
		if err != nil {
			return fmt.Errorf("kb: collections for AI: %w", err)
		}
		return nil
	})
	return out, err
}

// MemoryForAI returns the memory topics v's AI may read, newest change
// first: the general ones, and those of chatID when it is set. A paused
// memory returns its settings and no topic; sensitive topics are left out
// while they are off, and so is any topic hidden from AI.
func (s *Service) MemoryForAI(ctx context.Context, v Viewer, path AIPath, chatID int64) (Memory, error) {
	if chatID < 0 {
		return Memory{}, invalid("chat id must be positive")
	}
	out := Memory{Topics: []MemoryTopic{}}
	err := s.readForAI(ctx, v, path, func(tx pgx.Tx, sc scope) error {
		var err error
		if out.MemorySettings, err = readMemorySettings(ctx, tx, sc.viewer); err != nil || out.Paused {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT `+documentColumns+`, COALESCE(lv.markdown, '') FROM kb.documents d
			JOIN kb.collections c ON c.id = d.collection_id AND c.owner_id = $2 AND c.purpose = '`+memoryPurpose+`'
			LEFT JOIN kb.versions lv ON lv.document_id = d.id
				AND lv.version = (SELECT max(v.version) FROM kb.versions v WHERE v.document_id = d.id)
			WHERE `+readable("d")+` AND d.owner_id = $2 AND `+aiVisible("d")+`
			ORDER BY d.updated_at DESC, d.id`, sc.args()...)
		if err != nil {
			return fmt.Errorf("kb: memory for AI: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var markdown string
			d, err := scanDocument(rowWithExtra{rows, &markdown})
			if err != nil {
				return fmt.Errorf("kb: memory for AI: %w", err)
			}
			tied := chatOfTags(d.Tags)
			if tied != 0 && tied != chatID {
				continue
			}
			facts := memoryFacts(markdown)
			out.Topics = append(out.Topics, MemoryTopic{
				Document: d, Summary: memorySummary(facts), ChatID: tied,
				Sensitive: containsFold(d.Tags, sensitiveTag), Items: len(facts),
			})
		}
		return rows.Err()
	})
	return out, err
}

// CreateForAI creates a private note or process of v written by AI, in a
// collection AI may see (or none); text holding a secret is refused
// (ErrSecret).
func (s *Service) CreateForAI(ctx context.Context, v Viewer, in NewDocument, opID string) (Document, error) {
	return s.createDocument(ctx, v, in, opID, true)
}

// EditForAI writes a new, AI-made version of v's note from e.BaseVersion;
// the document must be one AI may read, a note or process, and not shared
// (ErrShared), all checked in the edit's transaction; text holding a
// secret is refused (ErrSecret).
func (s *Service) EditForAI(ctx context.Context, v Viewer, id string, e Edit, opID string) (Document, error) {
	return s.editDocument(ctx, v, id, e, opID, true)
}

// SetTagsForAI replaces the tags of v's document AI may read.
func (s *Service) SetTagsForAI(ctx context.Context, v Viewer, id string, tags []string, opID string) (Document, error) {
	return s.setTags(ctx, v, id, tags, opID, true)
}

// MoveForAI moves v's document AI may read into another collection AI may
// see (empty: the top level).
func (s *Service) MoveForAI(ctx context.Context, v Viewer, id string, p Placement, opID string) (Document, error) {
	return s.moveDocument(ctx, v, id, p, opID, true)
}

// TrashForAI moves v's document AI may read to the trash, as TrashDocument.
func (s *Service) TrashForAI(ctx context.Context, v Viewer, id, opID string) (Document, error) {
	return s.trashDocument(ctx, v, id, opID, true)
}

// RestoreForAI takes v's document AI may read out of the trash.
func (s *Service) RestoreForAI(ctx context.Context, v Viewer, id, opID string) (Document, error) {
	return s.restoreFromTrash(ctx, v, id, opID, true)
}

// SaveMessageForAI is SaveFromMessage for v's AI: the copy must be one AI
// may read (not into a collection hidden from AI, not from a chat v hid
// from AI), or nothing is saved.
func (s *Service) SaveMessageForAI(ctx context.Context, v Viewer, in SaveMessage, opID string) (SavedMessage, error) {
	return s.saveFromMessage(ctx, v, in, opID, true)
}
