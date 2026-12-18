package kb

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// What the owner's machine does to the owner's documents on its own, now
// that the knowledge base is managed by AI (owner decision 07/12/2026): it
// writes a new AI-made version of a document (CaptureUpdate), sends a
// duplicate or empty one to the trash (CaptureTrash), keeps the
// classification the Advisor chose (CaptureClassify), lists the documents
// for its weekly clean-up (CaptureList) and picks the crystal of a root
// topic branch (SetTopicArt). Every change goes through the same gates as
// the AI's other writes: never a document AI may not read, a shared one
// (but for a classification), a memory topic or a stored file; every one
// is undone through the version history or the trash. Changes share their
// own cap, apart from the captures' (MaxCapturesPerDay), and each needs an
// operation id so a retry never writes twice.

// MaxMachineChangesPerDay is how many updates, trashings and
// classifications the owner's machine may make for one owner in 24 hours.
const MaxMachineChangesPerDay = 200

// The operation kinds counted by MaxMachineChangesPerDay.
const (
	opCaptureUpdate   = "capture_update"
	opCaptureTrash    = "capture_trash"
	opCaptureClassify = "capture_classify"
)

// Bounds of the machine's list and trash reasons.
const (
	CaptureListMax       = 100
	CaptureExcerptMax    = 300
	MaxTrashReasonChars  = 200
	MaxTopicBranchChars  = 64
	ClassifySkipOwnerSet = "owner_set"
)

// Crystals are the crystals of the previous knowledge base a root topic
// branch may wear.
var Crystals = []string{"networking", "kubernetes", "linux", "observability", "docker", "weekly", "personal", "cloud",
	"ai", "database", "devops", "email", "legal", "marketing", "security", "webdev", "git", "api"}

// machineChange takes the owner's capture lock (shared with Capture, so two
// machines cannot both pass a cap) and refuses (ErrCaptureCap) a change
// past MaxMachineChangesPerDay. The change's own operation row, written
// before it, is counted.
func (s *Service) machineChange(ctx context.Context, tx pgx.Tx, owner int64) error {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext('kb:capture:' || $1::bigint::text))`, owner); err != nil {
		return fmt.Errorf("kb: machine change: %w", err)
	}
	var today int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM kb.operations WHERE user_id = $1 AND kind = ANY($2::text[])
		AND created_at > now() - interval '24 hours'`,
		owner, []string{opCaptureUpdate, opCaptureTrash, opCaptureClassify}).Scan(&today); err != nil {
		return fmt.Errorf("kb: machine change: %w", err)
	}
	if today > MaxMachineChangesPerDay {
		return ErrCaptureCap
	}
	return nil
}

// requireOpID refuses a machine change without an operation id: it would
// neither be counted against the cap nor be safe to retry.
func requireOpID(opID string) error {
	if opID == "" {
		return invalid("op_id is required")
	}
	return nil
}

// CaptureChange is a change of a document the owner's machine makes: every
// field left nil stays as it is, but at least one of Title, Markdown and
// Tags is set.
type CaptureChange struct {
	Title    *string `json:"title,omitempty"`
	Markdown *string `json:"markdown,omitempty"`
	// Tags replace the document's tags (an empty list removes them).
	Tags []string `json:"tags,omitempty"`
	// AIModel and Confidence describe the new version's writer.
	AIModel    string   `json:"ai_model,omitempty"`
	Confidence *float64 `json:"confidence,omitempty"`
}

func (c *CaptureChange) check() error {
	if c.Title == nil && c.Markdown == nil && c.Tags == nil {
		return invalid("give title, markdown or tags")
	}
	if c.Title != nil {
		title, err := checkTitle(*c.Title)
		if err != nil {
			return err
		}
		if title == "" {
			return invalid("title must not be empty")
		}
		c.Title = &title
	}
	if c.Markdown != nil {
		if err := checkMarkdown(*c.Markdown); err != nil {
			return err
		}
	}
	if c.Tags != nil {
		tags, err := normalizeTags(c.Tags)
		if err != nil {
			return err
		}
		c.Tags = tags
	}
	if c.AIModel != "" && !aiModelPattern.MatchString(c.AIModel) {
		return invalid("ai_model must be a model id: letters, digits and : . _ - only, at most 64 characters")
	}
	if c.Confidence != nil && (*c.Confidence < 0 || *c.Confidence > 1) {
		return invalid("confidence must be between 0 and 1")
	}
	return nil
}

// CaptureUpdate writes what the owner's machine changed in v's note or
// process id: a new AI-made version for a new title or text (also of a
// document a person wrote last), new tags. The document must be one AI may
// read, not shared (ErrShared) and not a memory topic; a secret in a new
// title or in the text added is refused (ErrSecret).
func (s *Service) CaptureUpdate(ctx context.Context, v Viewer, id string, c CaptureChange, opID string) (Document, error) {
	if err := requireOpID(opID); err != nil {
		return Document{}, err
	}
	if err := c.check(); err != nil {
		return Document{}, err
	}
	req := struct {
		ID string `json:"id"`
		CaptureChange
	}{id, c}
	return writeOnce(ctx, s, v, opID, opCaptureUpdate, req, func(tx pgx.Tx) (Document, error) {
		d, err := s.ownDocument(ctx, tx, v, id, notTrashed)
		if err != nil {
			return Document{}, err
		}
		if err := s.aiEditable(ctx, tx, d); err != nil {
			return Document{}, err
		}
		if err := s.aiOutsideMemory(ctx, tx, d.ID); err != nil {
			return Document{}, err
		}
		if err := s.machineChange(ctx, tx, v.UserID); err != nil {
			return Document{}, err
		}
		if c.Title != nil || c.Markdown != nil {
			if d, err = s.machineVersion(ctx, tx, v, d, c.Title, c.Markdown); err != nil {
				return Document{}, err
			}
		}
		if c.Tags != nil {
			if _, err := tx.Exec(ctx, `DELETE FROM kb.tags WHERE document_id = $1`, d.ID); err != nil {
				return Document{}, fmt.Errorf("kb: capture update: %w", err)
			}
			if err := insertTags(ctx, tx, d.ID, c.Tags); err != nil {
				return Document{}, err
			}
			if err := s.reindex(ctx, tx, d.ID); err != nil {
				return Document{}, err
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE kb.documents SET updated_at = $2, ai_model = COALESCE(NULLIF($3, ''), ai_model),
			confidence = COALESCE($4, confidence) WHERE id = $1`, d.ID, s.now(), c.AIModel, c.Confidence); err != nil {
			return Document{}, fmt.Errorf("kb: capture update: %w", err)
		}
		return s.reload(ctx, tx, d.ID)
	})
}

// machineVersion writes a new AI-made version of d with title and markdown
// (nil: as they are), refusing a secret in what it adds.
func (s *Service) machineVersion(ctx context.Context, tx pgx.Tx, v Viewer, d Document, title, markdown *string) (Document, error) {
	var current *string
	err := tx.QueryRow(ctx, `SELECT markdown FROM kb.versions WHERE document_id = $1 AND version = $2`, d.ID, d.Version).Scan(&current)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return Document{}, fmt.Errorf("kb: read version: %w", err)
	}
	newTitle, newMarkdown := d.Title, ""
	if current != nil {
		newMarkdown = *current
	}
	if title != nil {
		newTitle = *title
	}
	if markdown != nil {
		newMarkdown = *markdown
	}
	if err := s.refuseAddedSecrets(ctx, tx, d, newTitle, newMarkdown); err != nil {
		return Document{}, err
	}
	return s.newVersion(ctx, tx, v, d, d.Version, newTitle, newMarkdown, viaAI, "", 0)
}

// CaptureTrash sends v's document id to the trash for the owner's machine
// (a duplicate merged into keptID, or an empty one), saying why: like
// TrashForAI (refused when shared, ErrShared; logged, EventTrash), never a
// memory topic, restorable for TrashDays. keptID, when set, is another
// document of v AI may read, outside the trash.
func (s *Service) CaptureTrash(ctx context.Context, v Viewer, id, reason, keptID, opID string) (Document, error) {
	if err := requireOpID(opID); err != nil {
		return Document{}, err
	}
	reason = strings.TrimSpace(reason)
	if reason == "" || strings.ContainsAny(reason, "\r\n") || !utf8.ValidString(reason) || utf8.RuneCountInString(reason) > MaxTrashReasonChars {
		return Document{}, invalid("reason must be one line of 1 to %d characters", MaxTrashReasonChars)
	}
	if keptID != "" {
		var ok bool
		if keptID, ok = canonicalUUID(keptID); !ok {
			return Document{}, invalid("kept_id must be a document id")
		}
	}
	req := struct {
		ID     string `json:"id"`
		Reason string `json:"reason"`
		KeptID string `json:"kept_id,omitempty"`
	}{id, reason, keptID}
	return writeOnceLogged(ctx, s, v, opID, opCaptureTrash, req, func(tx pgx.Tx, rec *recorder) (Document, error) {
		d, err := s.ownDocument(ctx, tx, v, id, notTrashed)
		if err != nil {
			return Document{}, err
		}
		if err := s.aiChangeable(ctx, tx, d); err != nil {
			return Document{}, err
		}
		if err := s.aiOutsideMemory(ctx, tx, d.ID); err != nil {
			return Document{}, err
		}
		if keptID != "" {
			if err := s.keptDocument(ctx, tx, v, d.ID, keptID); err != nil {
				return Document{}, err
			}
		}
		if err := s.machineChange(ctx, tx, v.UserID); err != nil {
			return Document{}, err
		}
		if err := s.moveToTrash(ctx, tx, rec, []string{d.ID}); err != nil {
			return Document{}, err
		}
		if _, err := tx.Exec(ctx, `UPDATE kb.documents SET trash_reason = $2, trash_kept_id = $3 WHERE id = $1`,
			d.ID, reason, nullIfEmpty(keptID)); err != nil {
			return Document{}, fmt.Errorf("kb: capture trash: %w", err)
		}
		return s.reload(ctx, tx, d.ID)
	})
}

// keptDocument refuses (ErrInvalid) a kept document that is the trashed one
// itself, not v's, in the trash or one AI may not read.
func (s *Service) keptDocument(ctx context.Context, tx pgx.Tx, v Viewer, trashedID, keptID string) error {
	if keptID == trashedID {
		return invalid("kept_id must be another document")
	}
	var ok bool
	err := tx.QueryRow(ctx, `SELECT `+aiVisible("d")+` FROM kb.documents d
		WHERE d.id = $1 AND d.tenant_id = $2 AND d.owner_id = $3 AND d.deleted_at IS NULL`, keptID, s.tenantID, v.UserID).Scan(&ok)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !ok) {
		return invalid("kept_id must be another document of the owner outside the trash")
	}
	if err != nil {
		return fmt.Errorf("kb: kept document: %w", err)
	}
	return nil
}

// ClassifyResult says whether a classification of the Advisor was kept.
type ClassifyResult struct {
	Applied bool `json:"applied"`
	// Reason says why not: owner_set (the owner chose it by hand).
	Reason   string   `json:"reason,omitempty"`
	Document Document `json:"document"`
}

// CaptureClassify keeps the classification the Advisor chose for v's
// document id (one AI may read, outside the trash), unless the owner chose
// one by hand (Applied false, Reason owner_set; not an error). Raising it
// to confidential takes its publication and links away (logged,
// EventUnpublish).
func (s *Service) CaptureClassify(ctx context.Context, v Viewer, id string, class AdvisorClass, opID string) (ClassifyResult, error) {
	if err := requireOpID(opID); err != nil {
		return ClassifyResult{}, err
	}
	if err := class.check(); err != nil {
		return ClassifyResult{}, err
	}
	req := struct {
		ID string `json:"id"`
		AdvisorClass
	}{id, class}
	return writeOnceLogged(ctx, s, v, opID, opCaptureClassify, req, func(tx pgx.Tx, rec *recorder) (ClassifyResult, error) {
		d, err := s.ownDocument(ctx, tx, v, id, notTrashed)
		if err != nil {
			return ClassifyResult{}, err
		}
		if err := s.aiTouchable(ctx, tx, d.ID); err != nil {
			return ClassifyResult{}, err
		}
		if err := s.machineChange(ctx, tx, v.UserID); err != nil {
			return ClassifyResult{}, err
		}
		if d.ClassificationBy == ClassifiedByOwner {
			return ClassifyResult{Reason: ClassifySkipOwnerSet, Document: d}, nil
		}
		if err := s.classify(ctx, tx, rec, d, class.Classification, ClassifiedByAdvisor, class.Meta); err != nil {
			return ClassifyResult{}, err
		}
		out, err := s.reload(ctx, tx, d.ID)
		return ClassifyResult{Applied: true, Document: out}, err
	})
}

// CaptureListItem is a document as the machine's weekly clean-up reads it.
type CaptureListItem struct {
	ID               string   `json:"id"`
	Title            string   `json:"title"`
	Tags             []string `json:"tags"`
	Classification   string   `json:"classification"`
	ClassificationBy string   `json:"classification_by,omitempty"`
	// ClassificationMeta is the Advisor's last weighing; nil when none.
	ClassificationMeta *ClassificationMeta `json:"classification_meta,omitempty"`
	Origin             string              `json:"origin"`
	UpdatedAt          time.Time           `json:"updated_at"`
	// Shared is true while others can read the document (public or a live
	// share link): AI does not change it then (kb_shared).
	Shared bool `json:"shared"`
	// Excerpt is the start of the latest text, whitespace folded, at most
	// CaptureExcerptMax characters.
	Excerpt string `json:"excerpt"`
}

// CaptureListPage is one page; NextOffset is 0 on the last.
type CaptureListPage struct {
	Documents  []CaptureListItem `json:"documents"`
	NextOffset int               `json:"next_offset"`
}

// CaptureList lists v's documents AI may read, outside the trash and the
// memory, the latest changed first, limit (1 to CaptureListMax) from
// offset; unclassified only those still to weigh: never classified, or
// classified by the Advisor's fallback (it did not answer), but never one
// the owner classified.
func (s *Service) CaptureList(ctx context.Context, v Viewer, path AIPath, offset, limit int, unclassified bool) (CaptureListPage, error) {
	if limit < 1 || limit > CaptureListMax {
		return CaptureListPage{}, invalid("limit must be 1 to %d", CaptureListMax)
	}
	if offset < 0 || offset > MaxSearchOffset {
		return CaptureListPage{}, invalid("offset must be 0 to %d", MaxSearchOffset)
	}
	out := CaptureListPage{Documents: []CaptureListItem{}}
	err := s.readForAI(ctx, v, path, func(tx pgx.Tx, sc scope) error {
		rows, err := tx.Query(ctx, `SELECT d.id::text, d.title, ARRAY(SELECT t.tag FROM kb.tags t WHERE t.document_id = d.id ORDER BY t.tag),
				d.classification, COALESCE(d.classification_by, ''), d.classification_meta, d.origin, d.updated_at,
				(d.is_public OR EXISTS (SELECT 1 FROM kb.share_links l WHERE l.document_id = d.id AND l.revoked_at IS NULL
					AND (l.expires_at IS NULL OR l.expires_at > $4))),
				COALESCE((SELECT left(x.markdown, 2000) FROM kb.versions x WHERE x.document_id = d.id ORDER BY x.version DESC LIMIT 1), '')
			FROM kb.documents d
			WHERE d.tenant_id = $1 AND d.owner_id = $2 AND d.deleted_at IS NULL AND `+aiVisible("d")+`
				AND NOT EXISTS (SELECT 1 FROM kb.collections mc WHERE mc.id = d.collection_id AND mc.purpose = '`+memoryPurpose+`')
				AND (NOT $3 OR d.classification_by IS NULL
					OR (d.classification_by = 'advisor' AND d.classification_meta->>'verdict' = '`+VerdictFallback+`'))
			ORDER BY d.updated_at DESC, d.id LIMIT `+strconv.Itoa(limit+1)+` OFFSET `+strconv.Itoa(offset),
			sc.tenantID, sc.viewer, unclassified, s.now())
		if err != nil {
			return fmt.Errorf("kb: capture list: %w", err)
		}
		items, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (CaptureListItem, error) {
			var it CaptureListItem
			var text string
			err := r.Scan(&it.ID, &it.Title, &it.Tags, &it.Classification, &it.ClassificationBy, &it.ClassificationMeta, &it.Origin, &it.UpdatedAt, &it.Shared, &text)
			it.Excerpt = cutRunes(strings.Join(strings.Fields(text), " "), CaptureExcerptMax)
			if it.Tags == nil {
				it.Tags = []string{}
			}
			return it, err
		})
		if err != nil {
			return fmt.Errorf("kb: capture list: %w", err)
		}
		if len(items) > limit {
			items, out.NextOffset = items[:limit], offset+limit
		}
		out.Documents = items
		return nil
	})
	return out, err
}

// TopicArt is the crystal of a root branch of the owner's topic tree.
type TopicArt struct {
	Branch  string `json:"branch"`
	Crystal string `json:"crystal"`
}

// SetTopicArt keeps crystal (one of Crystals) for the root branch of v's
// topic tree (a tag without "/", whitespace collapsed, at most
// MaxTopicBranchChars), and returns every crystal of v.
func (s *Service) SetTopicArt(ctx context.Context, v Viewer, branch, crystal string) ([]TopicArt, error) {
	branch = strings.Join(strings.Fields(branch), " ")
	if branch == "" || strings.Contains(branch, "/") || !utf8.ValidString(branch) || utf8.RuneCountInString(branch) > MaxTopicBranchChars {
		return nil, invalid("branch must be a root topic without /, 1 to %d characters", MaxTopicBranchChars)
	}
	if !slices.Contains(Crystals, crystal) {
		return nil, invalid("crystal must be one of %s", strings.Join(Crystals, ", "))
	}
	return writeOnce(ctx, s, v, "", "set_topic_art", struct{}{}, func(tx pgx.Tx) ([]TopicArt, error) {
		if _, err := tx.Exec(ctx, `INSERT INTO kb.topic_art (owner_id, branch, crystal, updated_at) VALUES ($1, $2, $3, $4)
			ON CONFLICT (owner_id, branch) DO UPDATE SET crystal = EXCLUDED.crystal, updated_at = EXCLUDED.updated_at`,
			v.UserID, branch, crystal, s.now()); err != nil {
			return nil, fmt.Errorf("kb: topic art: %w", err)
		}
		return topicArt(ctx, tx, v.UserID)
	})
}

// ListTopicArt returns the crystals of v's root topic branches, by branch.
func (s *Service) ListTopicArt(ctx context.Context, v Viewer) ([]TopicArt, error) {
	if v.guest() {
		return nil, ErrForbidden
	}
	var out []TopicArt
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		var err error
		out, err = topicArt(ctx, tx, sc.viewer)
		return err
	})
	return out, err
}

func topicArt(ctx context.Context, tx pgx.Tx, owner int64) ([]TopicArt, error) {
	rows, err := tx.Query(ctx, `SELECT branch, crystal FROM kb.topic_art WHERE owner_id = $1 ORDER BY branch`, owner)
	if err != nil {
		return nil, fmt.Errorf("kb: topic art: %w", err)
	}
	list, err := pgx.CollectRows(rows, pgx.RowToStructByPos[TopicArt])
	if err != nil {
		return nil, fmt.Errorf("kb: topic art: %w", err)
	}
	if list == nil {
		list = []TopicArt{}
	}
	return list, nil
}

// cutRunes is v cut to at most maxRunes characters, trimmed.
func cutRunes(v string, maxRunes int) string {
	if utf8.RuneCountInString(v) <= maxRunes {
		return v
	}
	return strings.TrimSpace(string([]rune(v)[:maxRunes]))
}
