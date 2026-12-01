package kb

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// SetPinned pins a document v may read (their own, or a public one) or
// unpins it. Unpinning works on a document v can no longer read, so a pin
// never sticks.
func (s *Service) SetPinned(ctx context.Context, v Viewer, id string, pinned bool, opID string) error {
	req := struct {
		ID     string `json:"id"`
		Pinned bool   `json:"pinned"`
	}{id, pinned}
	_, err := writeOnce(ctx, s, v, opID, "set_pinned", req, func(tx pgx.Tx) (bool, error) {
		if !pinned {
			cid, ok := canonicalUUID(id)
			if !ok {
				return false, ErrNotFound
			}
			if _, err := tx.Exec(ctx, `DELETE FROM kb.pins WHERE user_id = $1 AND document_id = $2`, v.UserID, cid); err != nil {
				return false, fmt.Errorf("kb: unpin: %w", err)
			}
			return true, nil
		}
		d, err := readableDocument(ctx, tx, scope{tenantID: s.tenantID, viewer: v.UserID, others: true}, id)
		if err != nil {
			return false, err
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO kb.pins (user_id, document_id, sort_order, created_at)
			VALUES ($1, $2, COALESCE((SELECT max(sort_order) + 1 FROM kb.pins WHERE user_id = $1), 0), $3)
			ON CONFLICT (user_id, document_id) DO NOTHING`, v.UserID, d.ID, s.now()); err != nil {
			return false, fmt.Errorf("kb: pin: %w", err)
		}
		return true, nil
	})
	return err
}

// ListPins returns the documents v pinned that v may still read, in pin
// order.
func (s *Service) ListPins(ctx context.Context, v Viewer) ([]Document, error) {
	if v.guest() {
		return nil, ErrForbidden
	}
	var out []Document
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		rows, err := tx.Query(ctx, `SELECT `+documentColumns+` FROM kb.pins p JOIN kb.documents d ON d.id = p.document_id
			WHERE p.user_id = $2 AND `+readable("d")+` ORDER BY p.sort_order, p.created_at, d.id`, sc.args()...)
		if err != nil {
			return fmt.Errorf("kb: list pins: %w", err)
		}
		out, err = scanDocuments(rows)
		return err
	})
	return out, err
}
