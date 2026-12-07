package kb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

// How secret a document is (owner decision 07/12/2026, migration 0023):
// public may be published and shared, normal (the default) is private and
// may get a share link, confidential is read by its owner alone, never
// public and never shared. The Advisor chooses it from an abstract
// description of the document; the owner may choose it by hand, and then
// the Advisor no longer changes it. Raising a document to confidential
// takes its publication and every live share link away, logged like any
// change that takes something away.

// The classifications.
const (
	ClassPublic       = "public"
	ClassNormal       = "normal"
	ClassConfidential = "confidential"
)

// Who chose a classification.
const (
	ClassifiedByAdvisor = "advisor"
	ClassifiedByOwner   = "owner"
)

// The Advisor's verdicts.
const (
	VerdictConfident = "confident"
	VerdictUnsure    = "unsure"
	VerdictFallback  = "fallback"
)

var (
	classifications = []string{ClassPublic, ClassNormal, ClassConfidential}
	verdicts        = []string{VerdictConfident, VerdictUnsure, VerdictFallback}
)

// ErrConfidential refuses publishing a confidential document or making a
// share link for it: only its owner reads it.
var ErrConfidential = errors.New("kb: the document is confidential; only its owner reads it, it is never published or shared")

// ClassProbabilities are the Advisor's probability of each classification.
type ClassProbabilities struct {
	Public       float64 `json:"public"`
	Normal       float64 `json:"normal"`
	Confidential float64 `json:"confidential"`
}

// ClassificationMeta is how the Advisor weighed a document.
type ClassificationMeta struct {
	Probabilities ClassProbabilities `json:"probabilities"`
	// Verdict is confident, unsure (the stricter of the two likeliest) or
	// fallback (the Advisor did not answer: confidential until weighed again).
	Verdict string `json:"verdict"`
	// At is when the server kept it; set by the server.
	At time.Time `json:"at"`
}

func checkClassification(class string) error {
	if !slices.Contains(classifications, class) {
		return invalid("classification must be public, normal or confidential")
	}
	return nil
}

func (m *ClassificationMeta) check() error {
	for _, p := range []float64{m.Probabilities.Public, m.Probabilities.Normal, m.Probabilities.Confidential} {
		if p < 0 || p > 1 {
			return invalid("classification probabilities must be between 0 and 1")
		}
	}
	if !slices.Contains(verdicts, m.Verdict) {
		return invalid("classification verdict must be confident, unsure or fallback")
	}
	return nil
}

// AdvisorClass is a classification the Advisor chose, with how it weighed
// it (Meta may be nil).
type AdvisorClass struct {
	Classification string              `json:"classification"`
	Meta           *ClassificationMeta `json:"meta,omitempty"`
}

func (c *AdvisorClass) check() error {
	if err := checkClassification(c.Classification); err != nil {
		return err
	}
	if c.Meta != nil {
		return c.Meta.check()
	}
	return nil
}

// classify sets d's classification (d locked by the caller), by by, with
// meta when it is not nil. Raising it to confidential unpublishes d and
// revokes its live links, recorded as EventUnpublish when there was
// anything to take away.
func (s *Service) classify(ctx context.Context, tx pgx.Tx, rec *recorder, d Document, class, by string, meta *ClassificationMeta) error {
	now := s.now()
	if class == ClassConfidential {
		var linked bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.share_links WHERE document_id = $1 AND revoked_at IS NULL)`,
			d.ID).Scan(&linked); err != nil {
			return fmt.Errorf("kb: share links: %w", err)
		}
		if d.IsPublic || linked {
			rec.record(Event{Kind: EventUnpublish, Doc: d.ID, At: now.Unix()})
			if err := revokeLinks(ctx, tx, d.ID, now); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE kb.documents SET is_public = false, indexable = false WHERE id = $1`, d.ID); err != nil {
				return fmt.Errorf("kb: classify: %w", err)
			}
		}
	}
	var metaJSON []byte
	if meta != nil {
		m := *meta
		m.At = now.UTC()
		var err error
		if metaJSON, err = json.Marshal(m); err != nil {
			return fmt.Errorf("kb: classify: %w", err)
		}
	}
	if _, err := tx.Exec(ctx, `UPDATE kb.documents SET classification = $2, classification_by = $3,
		classification_meta = COALESCE($4::jsonb, classification_meta), updated_at = $5 WHERE id = $1`,
		d.ID, class, by, metaJSON, now); err != nil {
		return fmt.Errorf("kb: classify: %w", err)
	}
	return nil
}

// SetClassification sets the classification of v's document by hand: the
// Advisor no longer changes it. Raising it to confidential takes its
// publication and links away (logged, EventUnpublish).
func (s *Service) SetClassification(ctx context.Context, v Viewer, id, class, opID string) (Document, error) {
	if err := checkClassification(class); err != nil {
		return Document{}, err
	}
	req := struct {
		ID             string `json:"id"`
		Classification string `json:"classification"`
	}{id, class}
	return writeOnceLogged(ctx, s, v, opID, "set_classification", req, func(tx pgx.Tx, rec *recorder) (Document, error) {
		d, err := s.ownDocument(ctx, tx, v, id, notTrashed)
		if err != nil {
			return Document{}, err
		}
		if err := s.classify(ctx, tx, rec, d, class, ClassifiedByOwner, nil); err != nil {
			return Document{}, err
		}
		return s.reload(ctx, tx, d.ID)
	})
}

// refuseConfidential refuses sharing d (ErrConfidential) when it is
// confidential.
func refuseConfidential(d Document) error {
	if d.Classification == ClassConfidential {
		return ErrConfidential
	}
	return nil
}
