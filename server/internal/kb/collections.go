package kb

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// maxCollectionDepth bounds how deep collections nest.
const maxCollectionDepth = 8

// Collection is a folder of one owner's documents; collections nest.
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

func checkCollectionName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" || !utf8.ValidString(name) || utf8.RuneCountInString(name) > MaxTitleChars {
		return "", invalid("a collection name must be 1 to %d characters", MaxTitleChars)
	}
	return name, nil
}

// NewCollection is a collection to create.
type NewCollection struct {
	Name string `json:"name"`
	// ParentID is a collection of the creator, or empty for the top level.
	ParentID  string `json:"parent_id"`
	SortOrder int    `json:"sort_order"`
}

// CreateCollection creates a collection of v.
func (s *Service) CreateCollection(ctx context.Context, v Viewer, in NewCollection, opID string) (Collection, error) {
	name, err := checkCollectionName(in.Name)
	if err != nil {
		return Collection{}, err
	}
	return writeOnce(ctx, s, v, opID, "create_collection", in, func(tx pgx.Tx) (Collection, error) {
		var parent *string
		if in.ParentID != "" {
			pid, err := s.ownCollection(ctx, tx, v, in.ParentID)
			if err != nil {
				return Collection{}, err
			}
			if depth, err := collectionDepth(ctx, tx, pid); err != nil {
				return Collection{}, err
			} else if depth >= maxCollectionDepth {
				return Collection{}, invalid("collections nest at most %d deep", maxCollectionDepth)
			}
			parent = &pid
		}
		now := s.now()
		c, err := scanCollection(tx.QueryRow(ctx, `
			INSERT INTO kb.collections (id, tenant_id, owner_id, parent_id, name, sort_order, created_at, updated_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $7) RETURNING `+collectionColumns,
			newUUID(), s.tenantID, v.UserID, parent, name, in.SortOrder, now))
		if err != nil {
			return Collection{}, fmt.Errorf("kb: create collection: %w", err)
		}
		return c, nil
	})
}

// collectionDepth is how many collections lead to id, itself included.
func collectionDepth(ctx context.Context, tx pgx.Tx, id string) (int, error) {
	var depth int
	err := tx.QueryRow(ctx, `
		WITH RECURSIVE up (id, parent_id, depth) AS (
			SELECT id, parent_id, 1 FROM kb.collections WHERE id = $1
			UNION ALL
			SELECT c.id, c.parent_id, up.depth + 1 FROM kb.collections c JOIN up ON c.id = up.parent_id WHERE up.depth < $2
		)
		SELECT max(depth) FROM up`, id, maxCollectionDepth+1).Scan(&depth)
	if err != nil {
		return 0, fmt.Errorf("kb: collection depth: %w", err)
	}
	return depth, nil
}

// subtreeHeight is how many levels the collection id spans downwards,
// itself included.
func subtreeHeight(ctx context.Context, tx pgx.Tx, id string) (int, error) {
	var height int
	err := tx.QueryRow(ctx, `
		WITH RECURSIVE down (id, depth) AS (
			SELECT id, 1 FROM kb.collections WHERE id = $1
			UNION ALL
			SELECT c.id, down.depth + 1 FROM kb.collections c JOIN down ON c.parent_id = down.id WHERE down.depth < $2
		)
		SELECT max(depth) FROM down`, id, maxCollectionDepth+1).Scan(&height)
	if err != nil {
		return 0, fmt.Errorf("kb: collection height: %w", err)
	}
	return height, nil
}

// MoveCollection puts v's collection under another of v's collections
// (empty CollectionID: the top level) at a sort position. A collection never
// goes under itself or one of its own. A move under a collection hidden from
// AI (by itself or one above it) is logged (EventMoveCollection).
func (s *Service) MoveCollection(ctx context.Context, v Viewer, id string, p Placement, opID string) (Collection, error) {
	req := struct {
		ID string `json:"id"`
		Placement
	}{id, p}
	return writeOnceLogged(ctx, s, v, opID, "move_collection", req, func(tx pgx.Tx, rec *recorder) (Collection, error) {
		cid, err := s.ownCollection(ctx, tx, v, id)
		if err != nil {
			return Collection{}, err
		}
		// Moves of one owner's collections run one at a time, so two moves
		// cannot make a cycle together.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('kb:collections:' || $1::bigint::text, 0))`, v.UserID); err != nil {
			return Collection{}, fmt.Errorf("kb: move collection: %w", err)
		}
		var parent *string
		if p.CollectionID != "" {
			pid, err := s.ownCollection(ctx, tx, v, p.CollectionID)
			if err != nil {
				return Collection{}, err
			}
			var cycle bool
			if err := tx.QueryRow(ctx, `
				WITH RECURSIVE up (id, parent_id) AS (
					SELECT id, parent_id FROM kb.collections WHERE id = $1
					UNION
					SELECT c.id, c.parent_id FROM kb.collections c JOIN up ON c.id = up.parent_id
				)
				SELECT EXISTS (SELECT 1 FROM up WHERE id = $2)`, pid, cid).Scan(&cycle); err != nil {
				return Collection{}, fmt.Errorf("kb: move collection: %w", err)
			}
			if cycle {
				return Collection{}, invalid("a collection cannot go inside itself")
			}
			depth, err := collectionDepth(ctx, tx, pid)
			if err != nil {
				return Collection{}, err
			}
			height, err := subtreeHeight(ctx, tx, cid)
			if err != nil {
				return Collection{}, err
			}
			if depth+height > maxCollectionDepth {
				return Collection{}, invalid("collections nest at most %d deep", maxCollectionDepth)
			}
			parent = &pid
			hidden, err := hiddenChain(ctx, tx, pid)
			if err != nil {
				return Collection{}, err
			}
			if hidden {
				rec.record(Event{Kind: EventMoveCollection, Coll: cid, To: pid, At: s.now().Unix()})
			}
		}
		c, err := scanCollection(tx.QueryRow(ctx, `
			UPDATE kb.collections SET parent_id = $2, sort_order = $3, updated_at = $4 WHERE id = $1 RETURNING `+collectionColumns,
			cid, parent, p.SortOrder, s.now()))
		if err != nil {
			return Collection{}, fmt.Errorf("kb: move collection: %w", err)
		}
		return c, nil
	})
}

// ListCollections returns v's own collections, in tree and sort order.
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

// ErrNotEmpty: a collection still holds documents or collections, so it
// cannot be deleted.
var ErrNotEmpty = errors.New("kb: collection not empty")

// DeleteCollection deletes v's collection once it is empty: no
// sub-collection and no document outside the trash. Documents in the trash
// that were in it lose their collection and come back at the top level when
// restored (the foreign key sets it to null); when the collection was hidden
// from AI (by itself or one above it) they are hidden from AI themselves
// first, so a restore never shows AI what it could not read. The memory
// collection is never deleted.
func (s *Service) DeleteCollection(ctx context.Context, v Viewer, id string, opID string) error {
	req := struct {
		ID string `json:"id"`
	}{id}
	_, err := writeOnce(ctx, s, v, opID, "delete_collection", req, func(tx pgx.Tx) (struct{}, error) {
		cid, err := s.ownCollection(ctx, tx, v, id)
		if err != nil {
			return struct{}{}, err
		}
		// Runs one at a time with moves of this owner's collections, so a
		// collection cannot be moved under this one while it goes.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('kb:collections:' || $1::bigint::text, 0))`, v.UserID); err != nil {
			return struct{}{}, fmt.Errorf("kb: delete collection: %w", err)
		}
		var purpose bool
		var held bool
		if err := tx.QueryRow(ctx, `
			SELECT c.purpose IS NOT NULL,
				EXISTS (SELECT 1 FROM kb.collections k WHERE k.parent_id = c.id)
				OR EXISTS (SELECT 1 FROM kb.documents d WHERE d.collection_id = c.id AND d.deleted_at IS NULL)
			FROM kb.collections c WHERE c.id = $1`, cid).Scan(&purpose, &held); err != nil {
			return struct{}{}, fmt.Errorf("kb: delete collection: %w", err)
		}
		if purpose {
			return struct{}{}, ErrForbidden
		}
		if held {
			return struct{}{}, ErrNotEmpty
		}
		hidden, err := hiddenChain(ctx, tx, cid)
		if err != nil {
			return struct{}{}, err
		}
		if hidden {
			if _, err := tx.Exec(ctx, `UPDATE kb.documents SET hidden_from_ai = true WHERE collection_id = $1`, cid); err != nil {
				return struct{}{}, fmt.Errorf("kb: delete collection: %w", err)
			}
		}
		if _, err := tx.Exec(ctx, `DELETE FROM kb.collections WHERE id = $1`, cid); err != nil {
			return struct{}{}, fmt.Errorf("kb: delete collection: %w", err)
		}
		return struct{}{}, nil
	})
	return err
}
