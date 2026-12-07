package kb

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// Collection is a system collection of one owner: the memory («Trí nhớ»,
// purpose memory, with the topics below it) or «AI ghi» (purpose
// ai_inbox), and the collections under them. People no longer make
// collections (ADR 0044): migration 0022 turned theirs into tags, and a
// top-level collection must have a purpose. The package makes the system
// ones on first use; nothing outside it creates, moves or deletes one.
type Collection struct {
	ID           string    `json:"id"`
	ParentID     string    `json:"parent_id,omitempty"`
	Name         string    `json:"name"`
	SortOrder    int       `json:"sort_order"`
	HiddenFromAI bool      `json:"hidden_from_ai"`
	Purpose      string    `json:"purpose,omitempty"`
	CreatedAt    time.Time `json:"created_at"`
	UpdatedAt    time.Time `json:"updated_at"`
}

const collectionColumns = `id::text, COALESCE(parent_id::text, ''), name, sort_order, hidden_from_ai, COALESCE(purpose, ''), created_at, updated_at`

func scanCollection(row pgx.Row) (Collection, error) {
	var c Collection
	err := row.Scan(&c.ID, &c.ParentID, &c.Name, &c.SortOrder, &c.HiddenFromAI, &c.Purpose, &c.CreatedAt, &c.UpdatedAt)
	return c, err
}

// ListCollections returns v's own (system) collections, in tree and sort
// order.
func (s *Service) ListCollections(ctx context.Context, v Viewer) ([]Collection, error) {
	if v.guest() {
		return nil, ErrForbidden
	}
	var out []Collection
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		rows, err := tx.Query(ctx, `SELECT `+collectionColumns+` FROM kb.collections
			WHERE tenant_id = $1 AND owner_id = $2 ORDER BY parent_id NULLS FIRST, sort_order, created_at, id`, sc.tenantID, sc.viewer)
		if err != nil {
			return fmt.Errorf("kb: list collections: %w", err)
		}
		defer rows.Close()
		out = []Collection{}
		for rows.Next() {
			c, err := scanCollection(rows)
			if err != nil {
				return fmt.Errorf("kb: list collections: %w", err)
			}
			out = append(out, c)
		}
		return rows.Err()
	})
	return out, err
}
