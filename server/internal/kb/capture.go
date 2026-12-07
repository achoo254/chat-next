package kb

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

// What a document's origin says (ADR 0043): a person wrote it, or the
// owner's machine captured it on its own from one of its sources.
const (
	OriginHuman       = "human"
	OriginAIChat      = "ai_chat"
	OriginAISession   = "ai_session"
	OriginWorkGroup   = "work_group"
	OriginIntelDigest = "intel_digest"
	OriginArchDigest  = "arch_digest"
)

// CaptureOrigins are the origins a capture may name: every one but human.
var CaptureOrigins = []string{OriginAIChat, OriginAISession, OriginWorkGroup, OriginIntelDigest, OriginArchDigest}

// aiInboxPurpose is the purpose of the «AI ghi» collection, where every
// capture lands until it is sorted; like the memory, it cannot be deleted.
const aiInboxPurpose = "ai_inbox"

// AIInboxPurpose is aiInboxPurpose for other packages (Collection.Purpose).
const AIInboxPurpose = aiInboxPurpose

// aiInboxNames are the names the «AI ghi» collection is made with, by the
// capture's language.
var aiInboxNames = map[string]string{"vi": "AI ghi", "en": "AI captures"}

// MaxCapturesPerDay is how many documents the AI may capture for one owner
// in 24 hours; past it the capture is refused until the window moves.
const MaxCapturesPerDay = 50

var (
	// ErrCaptureCap is a capture past MaxCapturesPerDay.
	ErrCaptureCap = errors.New("kb: the AI has captured as many documents as it may today")
	// ErrCaptureOff is a capture while the owner has hidden «AI ghi» from AI:
	// the owner does not want the AI writing there.
	ErrCaptureOff = errors.New("kb: the owner hid the AI capture collection from AI")
)

// An origin_ref and an ai_model are ids, never words of the source: letters,
// digits and a few separators only (the migration checks the same).
var (
	originRefPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9:._/-]{0,199}$`)
	aiModelPattern   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$`)
)

// Capture is a document the owner's machine writes on its own.
type Capture struct {
	Title    string `json:"title"`
	Markdown string `json:"markdown"`
	// Lang is vi or en.
	Lang string `json:"lang"`
	// Origin is one of CaptureOrigins.
	Origin string `json:"origin"`
	// OriginRef identifies the source (a session, a chat and a range of its
	// messages, news ids); empty when there is none.
	OriginRef string `json:"origin_ref"`
	// AIModel is the model that wrote it; empty when unknown.
	AIModel string `json:"ai_model"`
	// Confidence is the writer's own, 0 to 1.
	Confidence float64 `json:"confidence"`
	// Tags are kept as SetTags keeps them (topic paths such as Hạ tầng/Ceph).
	Tags []string `json:"tags,omitempty"`
	// Class is the classification the Advisor chose; nil leaves the default.
	Class *AdvisorClass `json:"class,omitempty"`
}

func (in Capture) check() error {
	if !slices.Contains(CaptureOrigins, in.Origin) {
		return invalid("origin must be one of ai_chat, ai_session, work_group, intel_digest, arch_digest")
	}
	if in.OriginRef != "" && !originRefPattern.MatchString(in.OriginRef) {
		return invalid("origin_ref must be an id: letters, digits and : . _ / - only, at most 200 characters")
	}
	if in.AIModel != "" && !aiModelPattern.MatchString(in.AIModel) {
		return invalid("ai_model must be a model id: letters, digits and : . _ - only, at most 64 characters")
	}
	if in.Confidence < 0 || in.Confidence > 1 {
		return invalid("confidence must be between 0 and 1")
	}
	if in.Class != nil {
		return in.Class.check()
	}
	return nil
}

// Capture writes a document the owner's machine captured on its own (ADR
// 0043): private, in the owner's «AI ghi» collection (made on first use),
// AI-made, never holding a secret, with where it came from, its tags and
// the classification the Advisor chose (when given); at most
// MaxCapturesPerDay in 24 hours. It goes through the same transition gate
// as every write, so its version history undoes it and the trash takes it.
func (s *Service) Capture(ctx context.Context, v Viewer, in Capture, opID string) (Document, error) {
	if err := in.check(); err != nil {
		return Document{}, err
	}
	title, err := checkTitle(in.Title)
	if err != nil {
		return Document{}, err
	}
	if title == "" {
		return Document{}, invalid("title must not be empty")
	}
	if err := checkMarkdown(in.Markdown); err != nil {
		return Document{}, err
	}
	if in.Lang != "vi" && in.Lang != "en" {
		return Document{}, invalid("lang must be vi or en")
	}
	if err := refuseSecrets(title, in.Markdown); err != nil {
		return Document{}, err
	}
	tags, err := normalizeTags(in.Tags)
	if err != nil {
		return Document{}, err
	}
	return writeOnceLogged(ctx, s, v, opID, "capture_document", in, func(tx pgx.Tx, rec *recorder) (Document, error) {
		// One capture of an owner at a time, so two machines cannot both pass the cap.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext('kb:capture:' || $1::bigint::text))`, v.UserID); err != nil {
			return Document{}, fmt.Errorf("kb: capture: %w", err)
		}
		var today int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM kb.documents WHERE owner_id = $1 AND origin <> 'human' AND created_at > $2`,
			v.UserID, s.now().Add(-24*time.Hour)).Scan(&today); err != nil {
			return Document{}, fmt.Errorf("kb: capture: %w", err)
		}
		if today >= MaxCapturesPerDay {
			return Document{}, ErrCaptureCap
		}
		inbox, err := s.aiInbox(ctx, tx, v, in.Lang)
		if err != nil {
			return Document{}, err
		}
		if hidden, err := hiddenChain(ctx, tx, inbox); err != nil {
			return Document{}, err
		} else if hidden {
			return Document{}, ErrCaptureOff
		}
		d, err := s.insertDocument(ctx, tx, v, NewDocument{
			Title: title, Markdown: in.Markdown, Kind: "note", Lang: in.Lang, Scope: ScopePersonal, Tags: tags,
		}, viaAI, inbox)
		if err != nil {
			return Document{}, err
		}
		if err := s.aiWritten(ctx, tx, d.ID); err != nil {
			return Document{}, err
		}
		if _, err := tx.Exec(ctx, `UPDATE kb.documents SET origin = $2, origin_ref = NULLIF($3, ''), ai_model = NULLIF($4, ''), confidence = $5
			WHERE id = $1`, d.ID, in.Origin, in.OriginRef, in.AIModel, in.Confidence); err != nil {
			return Document{}, fmt.Errorf("kb: capture: %w", err)
		}
		if in.Class != nil {
			if err := s.classify(ctx, tx, rec, d, in.Class.Classification, ClassifiedByAdvisor, in.Class.Meta); err != nil {
				return Document{}, err
			}
		}
		return s.reload(ctx, tx, d.ID)
	})
}

// aiInbox is the id of v's «AI ghi» collection, made on first use.
func (s *Service) aiInbox(ctx context.Context, tx pgx.Tx, v Viewer, lang string) (string, error) {
	if _, err := tx.Exec(ctx, `INSERT INTO kb.collections (id, tenant_id, owner_id, name, sort_order, purpose, created_at, updated_at)
		VALUES ($1, $2, $3, $4, -1, '`+aiInboxPurpose+`', $5, $5)
		ON CONFLICT (owner_id, purpose) WHERE purpose IS NOT NULL DO NOTHING`,
		newUUID(), s.tenantID, v.UserID, aiInboxNames[lang], s.now()); err != nil {
		return "", fmt.Errorf("kb: AI capture collection: %w", err)
	}
	var id string
	if err := tx.QueryRow(ctx, `SELECT id::text FROM kb.collections WHERE owner_id = $1 AND purpose = '`+aiInboxPurpose+`'`, v.UserID).Scan(&id); err != nil {
		return "", fmt.Errorf("kb: AI capture collection: %w", err)
	}
	return id, nil
}

// MarkReviewed records that the owner looked at v's document id (an AI
// capture or any other): reviewed_at is now. Marking again moves it.
func (s *Service) MarkReviewed(ctx context.Context, v Viewer, id, opID string) (Document, error) {
	req := struct {
		ID string `json:"id"`
	}{id}
	return writeOnce(ctx, s, v, opID, "mark_reviewed", req, func(tx pgx.Tx) (Document, error) {
		d, err := s.ownDocument(ctx, tx, v, id, notTrashed)
		if err != nil {
			return Document{}, err
		}
		if _, err := tx.Exec(ctx, `UPDATE kb.documents SET reviewed_at = $2 WHERE id = $1`, d.ID, s.now()); err != nil {
			return Document{}, fmt.Errorf("kb: mark reviewed: %w", err)
		}
		return s.reload(ctx, tx, d.ID)
	})
}
