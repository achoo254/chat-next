package kb

import (
	"context"
	"errors"
	"fmt"
	"strings"
)

// SaveMetricsAnalysis keeps an AI analysis of a metric board (ADR 0036) as
// a note of the board's owner written by AI, so a secret in the text is
// refused as in any AI write (ErrSecret), in a top-level collection named
// collection that AI may see, made when missing. With docID, a document of
// the owner AI may still edit gets a new version instead (an analysis the
// owner asked to run again); one deleted, shared or moved where AI may not
// go is left as it is and a new document made. Returns the document's id,
// or "" without an error when the knowledge base does not take it now (its
// writes are closed, the text holds a secret, or the collection cannot be
// used): the analysis is kept without a document.
func (s *Service) SaveMetricsAnalysis(ctx context.Context, owner int64, collection, title, markdown, docID string) (string, error) {
	v := Viewer{UserID: owner}
	if docID != "" {
		doc, err := s.GetDocument(ctx, v, docID)
		if err == nil && doc.DeletedAt == nil {
			if out, err := s.EditForAI(ctx, v, docID, Edit{BaseVersion: doc.Version, Title: title, Markdown: markdown}, ""); err == nil {
				return out.ID, nil
			}
		}
	}
	colID, err := s.metricsCollection(ctx, v, collection)
	if refused(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	doc, err := s.CreateForAI(ctx, v, NewDocument{Title: title, Markdown: markdown, Kind: "note", Lang: "vi", CollectionID: colID}, "")
	if refused(err) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("kb: metric analysis: %w", err)
	}
	return doc.ID, nil
}

// refused: the knowledge base does not take the write, for good or for now.
func refused(err error) bool {
	for _, e := range []error{ErrClosed, ErrSecret, ErrForbidden, ErrInvalid, ErrMemoryRememberOnly} {
		if errors.Is(err, e) {
			return true
		}
	}
	return false
}

// metricsCollection is v's top-level collection named name that AI may
// see, made when there is none.
func (s *Service) metricsCollection(ctx context.Context, v Viewer, name string) (string, error) {
	list, err := s.ListCollections(ctx, v)
	if err != nil {
		return "", fmt.Errorf("kb: metric analysis collection: %w", err)
	}
	for _, c := range list {
		if c.ParentID == "" && !c.HiddenFromAI && strings.EqualFold(strings.TrimSpace(c.Name), strings.TrimSpace(name)) {
			return c.ID, nil
		}
	}
	c, err := s.CreateCollection(ctx, v, NewCollection{Name: name}, "")
	if err != nil {
		return "", fmt.Errorf("kb: metric analysis collection: %w", err)
	}
	return c.ID, nil
}
