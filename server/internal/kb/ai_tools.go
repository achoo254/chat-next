package kb

import (
	"context"
	"encoding/json"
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

// MemoryPurpose is the purpose of the memory collection (Collection.Purpose).
const MemoryPurpose = memoryPurpose

// ErrMemoryRememberOnly refuses an AI write into or out of the memory
// collection other than Remember and ApplyMemoryReview: a memory topic
// edited or retagged. The memory's
// own rules (pause, sensitive topics, never-kept numbers, undo) hold only
// on those paths.
var ErrMemoryRememberOnly = errors.New("kb: AI writes the memory only by remembering a fact or by a memory check the user approved; save this somewhere else")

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

// memoryChatHidden is the condition, on the documents row alias d, that it
// is a memory topic tied (tag chat:N) to a chat its owner hid from AI. As
// kb.ai_hidden reads the chat a document was saved from, the owner's
// membership tells, else the kept choice, and neither of them is hidden.
func memoryChatHidden(d string) string {
	chat := `(CASE WHEN ct.tag ~ '^chat:[1-9][0-9]{0,17}$' THEN substr(ct.tag, 6)::bigint END)`
	return `EXISTS (SELECT 1 FROM kb.collections mc
		JOIN kb.tags ct ON ct.document_id = ` + d + `.id AND ct.tag ~ '^chat:[1-9][0-9]{0,17}$'
		LEFT JOIN public.chat_members cm ON cm.chat_id = ` + chat + ` AND cm.user_id = ` + d + `.owner_id
		LEFT JOIN kb.chat_ai_snapshots a ON a.chat_id = ` + chat + ` AND a.user_id = ` + d + `.owner_id
		WHERE mc.id = ` + d + `.collection_id AND mc.purpose = '` + memoryPurpose + `'
			AND (cm.hidden_from_ai IS TRUE OR a.hidden_from_ai IS TRUE
				OR (cm.user_id IS NULL AND a.user_id IS NULL)
				OR (cm.user_id IS NOT NULL AND cm.hidden_from_ai IS NULL)))`
}

// aiVisible is the condition, on the documents row alias d, that AI may
// read it: not hidden from AI, not withheld by the memory settings, and not
// a memory topic of a chat hidden from AI.
func aiVisible(d string) string {
	return `NOT kb.ai_hidden(` + d + `.id) AND NOT ` + memoryWithheld(d) + ` AND NOT ` + memoryChatHidden(d)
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

// aiChangeable refuses an AI change of d (locked by the caller): one AI
// may not read (as ErrNotFound), or one others can read (ErrShared), since
// trashing, retagging or moving a shared document changes what others see
// (trashing even stops its links). The check runs in the change's own
// transaction under the document's lock.
func (s *Service) aiChangeable(ctx context.Context, tx pgx.Tx, d Document) error {
	if err := s.aiTouchable(ctx, tx, d.ID); err != nil {
		return err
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

// aiEditable is aiChangeable for a new version: d must also be a Markdown
// note or process.
func (s *Service) aiEditable(ctx context.Context, tx pgx.Tx, d Document) error {
	if err := s.aiChangeable(ctx, tx, d); err != nil {
		return err
	}
	if !slices.Contains(writableKinds, d.Kind) {
		return invalid("only Markdown notes and processes are edited by AI; this is a %s document", d.Kind)
	}
	return nil
}

// aiOutsideMemory refuses (ErrMemoryRememberOnly) an AI write that leaves
// document id in v's memory collection; only Remember writes there.
func (s *Service) aiOutsideMemory(ctx context.Context, tx pgx.Tx, id string) error {
	var inMemory bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.documents d
		JOIN kb.collections c ON c.id = d.collection_id AND c.purpose = '`+memoryPurpose+`' WHERE d.id = $1)`, id).Scan(&inMemory); err != nil {
		return fmt.Errorf("kb: memory collection: %w", err)
	}
	if inMemory {
		return ErrMemoryRememberOnly
	}
	return nil
}

// aiWritten checks a document AI just wrote, in the write's transaction:
// one AI may read, outside the memory collection.
func (s *Service) aiWritten(ctx context.Context, tx pgx.Tx, id string) error {
	if err := s.aiTouchable(ctx, tx, id); err != nil {
		return err
	}
	return s.aiOutsideMemory(ctx, tx, id)
}

// AddedText is the lines of after that before does not hold (a line held
// twice before covers two), in order: what an edit adds. AI edits are
// checked for secrets on this text only, so a line already in a note does
// not block every later change to it; the MCP preview checks the same.
func AddedText(before, after string) string {
	have := map[string]int{}
	for _, line := range strings.Split(strings.ReplaceAll(before, "\r\n", "\n"), "\n") {
		have[strings.TrimSpace(line)]++
	}
	var added []string
	for _, line := range strings.Split(strings.ReplaceAll(after, "\r\n", "\n"), "\n") {
		if key := strings.TrimSpace(line); have[key] > 0 {
			have[key]--
			continue
		}
		added = append(added, line)
	}
	return strings.Join(added, "\n")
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
	Tag   string
	Kind  string
	Scope Scope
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

// CollectionsForAI returns v's (system) collections that are not hidden
// from AI (by themselves or one above), in tree and sort order; the memory
// collection is left out while the memory is paused.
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
// first: the general ones, and those of chatID when it is set; a topic of
// one repository or one machine is for the machines that sync it
// (ReviewMemoryForAI with every scope), not for a chat session. A paused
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
			if (tied != 0 && tied != chatID) || !scopeOfTags(d.Tags).broad() {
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

// CreateForAI creates a private note or process of v written by AI, in no
// collection; text holding a secret is refused (ErrSecret).
func (s *Service) CreateForAI(ctx context.Context, v Viewer, in NewDocument, opID string) (Document, error) {
	return s.createDocument(ctx, v, in, opID, true)
}

// EditForAI writes a new, AI-made version of v's note from e.BaseVersion;
// the document must be one AI may read, a note or process, not shared
// (ErrShared) and not a memory topic (ErrMemoryRememberOnly), all checked in
// the edit's transaction; a secret in the title it sets or in the text it
// adds (AddedText) is refused (ErrSecret).
func (s *Service) EditForAI(ctx context.Context, v Viewer, id string, e Edit, opID string) (Document, error) {
	return s.editDocument(ctx, v, id, e, opID, true)
}

// SetTagsForAI replaces the tags of v's document AI may read that is not
// shared (ErrShared) nor a memory topic (ErrMemoryRememberOnly: its tags
// tie it to a chat and mark it sensitive).
func (s *Service) SetTagsForAI(ctx context.Context, v Viewer, id string, tags []string, opID string) (Document, error) {
	return s.setTags(ctx, v, id, tags, opID, true)
}

// TrashForAI moves v's document AI may read to the trash, as TrashDocument;
// a shared one is refused (ErrShared), since trashing stops its links.
func (s *Service) TrashForAI(ctx context.Context, v Viewer, id, opID string) (Document, error) {
	return s.trashDocument(ctx, v, id, opID, true)
}

// RestoreForAI takes v's document AI may read out of the trash; a public
// one is refused (ErrShared), since restoring publishes it again.
func (s *Service) RestoreForAI(ctx context.Context, v Viewer, id, opID string) (Document, error) {
	return s.restoreFromTrash(ctx, v, id, opID, true)
}

// SaveMessageForAI is SaveFromMessage for v's AI: the copy must be one AI
// may read (not from a chat v hid from AI), or nothing is saved.
func (s *Service) SaveMessageForAI(ctx context.Context, v Viewer, in SaveMessage, opID string) (SavedMessage, error) {
	return s.saveFromMessage(ctx, v, in, opID, true)
}

// CreatedForAI returns what CreateForAI answered v for in under opID, when
// that write already completed (done true), so a retry whose answer was
// lost gets it before asking the user again; ErrOpReused when opID named
// another request. A document AI may no longer read is not answered.
func (s *Service) CreatedForAI(ctx context.Context, v Viewer, path AIPath, in NewDocument, opID string) (Document, bool, error) {
	if in.Scope == "" {
		in.Scope = ScopePersonal // as createDocument fingerprints it
	}
	var out Document
	var done bool
	err := s.readForAI(ctx, v, path, func(tx pgx.Tx, sc scope) error {
		var err error
		if out, done, err = replayed[NewDocument, Document](ctx, tx, sc.viewer, opID, "create_document", in); err != nil || !done {
			return err
		}
		done, err = s.stillAIVisible(ctx, tx, out.ID)
		return err
	})
	if err != nil || !done {
		return Document{}, false, err
	}
	return out, true, nil
}

// EditedForAI returns what EditForAI answered v under opID, when that write
// already completed on document id (done true). The edit's request is
// built from the note as it was, which a retry no longer sees, so the
// caller ties the retry to the first call itself (the MCP confirm token).
// An opID used for anything else is ErrOpReused.
func (s *Service) EditedForAI(ctx context.Context, v Viewer, path AIPath, id, opID string) (Document, bool, error) {
	id, ok := canonicalUUID(id)
	if !ok || opID == "" {
		return Document{}, false, nil
	}
	if !opIDPattern.MatchString(opID) {
		return Document{}, false, invalid("operation id must be 1 to 128 letters, digits or . _ : -")
	}
	var out Document
	var done bool
	err := s.readForAI(ctx, v, path, func(tx pgx.Tx, sc scope) error {
		var kind string
		var result []byte
		err := tx.QueryRow(ctx, `SELECT kind, result FROM kb.operations WHERE user_id = $1 AND op_id = $2`, sc.viewer, opID).Scan(&kind, &result)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("kb: operation: %w", err)
		}
		if kind != "edit_document" {
			return ErrOpReused
		}
		if result == nil {
			return nil
		}
		if err := json.Unmarshal(result, &out); err != nil {
			return fmt.Errorf("kb: operation result: %w", err)
		}
		if out.ID != id {
			return ErrOpReused
		}
		done, err = s.stillAIVisible(ctx, tx, out.ID)
		return err
	})
	if err != nil || !done {
		return Document{}, false, err
	}
	return out, true, nil
}

// stillAIVisible reports whether AI may read document id now.
func (s *Service) stillAIVisible(ctx context.Context, tx pgx.Tx, id string) (bool, error) {
	var visible bool
	err := tx.QueryRow(ctx, `SELECT `+aiVisible("d")+` FROM kb.documents d WHERE d.id = $1 AND d.tenant_id = $2`, id, s.tenantID).Scan(&visible)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("kb: AI visibility: %w", err)
	}
	return visible, nil
}

// FormerCollectionTag is the tag the name of collection id became when
// people's collections were removed (migration 0022), read from a document
// of v's AI may read that was in it; "" when none is known. An AI caller
// that still names an old collection keeps its grouping through the tag.
func (s *Service) FormerCollectionTag(ctx context.Context, v Viewer, path AIPath, id string) (string, error) {
	id, ok := canonicalUUID(id)
	if !ok {
		return "", nil
	}
	tag := ""
	err := s.readForAI(ctx, v, path, func(tx pgx.Tx, sc scope) error {
		err := tx.QueryRow(ctx, `SELECT e->>'tag' FROM kb.documents d, jsonb_array_elements(d.former_collections) e
			WHERE d.tenant_id = $1 AND d.owner_id = $2 AND d.former_collections IS NOT NULL AND e->>'id' = $3 AND `+aiVisible("d")+`
			LIMIT 1`, sc.tenantID, sc.viewer, id).Scan(&tag)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("kb: former collection: %w", err)
		}
		return nil
	})
	return tag, err
}
