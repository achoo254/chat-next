package metrics

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// Board is a metric board of its owner.
type Board struct {
	ID        int64     `json:"id"`
	Name      string    `json:"name"`
	Paused    bool      `json:"paused"`
	CreatedAt time.Time `json:"created_at"`
}

// Source is a source of a board, without its config or secret.
type Source struct {
	ID         int64
	Kind       string
	Name       string
	Status     string
	Paused     bool
	LastItemAt *time.Time
}

// Metric is a metric of a board.
type Metric struct {
	ID     int64
	Name   string
	Unit   string
	Period string
	Pinned bool
	Sort   int32
}

// ListBoards returns the owner's boards, oldest first.
func (s *Service) ListBoards(ctx context.Context, owner int64) ([]Board, error) {
	if err := s.check(owner); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id, name, paused, created_at FROM metrics.boards WHERE owner_id = $1 ORDER BY id`, owner)
	if err != nil {
		return nil, fmt.Errorf("metrics: list boards: %w", err)
	}
	boards, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Board, error) {
		var b Board
		err := r.Scan(&b.ID, &b.Name, &b.Paused, &b.CreatedAt)
		return b, err
	})
	if err != nil {
		return nil, fmt.Errorf("metrics: list boards: %w", err)
	}
	return boards, nil
}

// CreateBoard makes a board of the owner named name (trimmed, 1 to
// MaxNameRunes characters). opID makes it run once (see once).
func (s *Service) CreateBoard(ctx context.Context, owner int64, name, opID string) (Board, error) {
	if err := s.check(owner); err != nil {
		return Board{}, err
	}
	name, err := cleanName(name)
	if err != nil {
		return Board{}, err
	}
	var board Board
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// One owner's creations run one at a time, so the limit holds.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('metrics:boards:' || $1::bigint::text, 0))`, owner); err != nil {
			return fmt.Errorf("metrics: lock boards: %w", err)
		}
		board, err = once(ctx, tx, owner, opID, "create_board", name, func() (Board, error) {
			var n int
			if err := tx.QueryRow(ctx, `SELECT count(*) FROM metrics.boards WHERE owner_id = $1`, owner).Scan(&n); err != nil {
				return Board{}, fmt.Errorf("metrics: count boards: %w", err)
			}
			if n >= MaxBoards {
				return Board{}, ErrLimit
			}
			b := Board{Name: name}
			if err := tx.QueryRow(ctx, `
				INSERT INTO metrics.boards (owner_id, name) VALUES ($1, $2) RETURNING id, paused, created_at`,
				owner, name).Scan(&b.ID, &b.Paused, &b.CreatedAt); err != nil {
				return Board{}, fmt.Errorf("metrics: create board: %w", err)
			}
			return b, nil
		})
		return err
	})
	if err != nil {
		return Board{}, err
	}
	return board, nil
}

// RenameBoard renames a board of the owner. Renaming to the same name
// changes nothing and succeeds.
func (s *Service) RenameBoard(ctx context.Context, owner, boardID int64, name string) (Board, error) {
	if err := s.check(owner); err != nil {
		return Board{}, err
	}
	name, err := cleanName(name)
	if err != nil {
		return Board{}, err
	}
	var b Board
	err = s.inBoard(ctx, owner, boardID, true, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, `
			UPDATE metrics.boards SET name = $3, updated_at = CASE WHEN name = $3 THEN updated_at ELSE now() END
			WHERE id = $1 AND owner_id = $2 RETURNING id, name, paused, created_at`,
			boardID, owner, name).Scan(&b.ID, &b.Name, &b.Paused, &b.CreatedAt); err != nil {
			return fmt.Errorf("metrics: rename board: %w", err)
		}
		return nil
	})
	if err != nil {
		return Board{}, err
	}
	return b, nil
}

// DeleteBoard deletes a board of the owner and everything below it.
// Deleting it again answers ErrNotFound.
func (s *Service) DeleteBoard(ctx context.Context, owner, boardID int64) error {
	return s.inBoard(ctx, owner, boardID, true, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM metrics.boards WHERE id = $1 AND owner_id = $2`, boardID, owner); err != nil {
			return fmt.Errorf("metrics: delete board: %w", err)
		}
		return nil
	})
}

// ListSources returns the sources of a board of the owner, oldest first.
func (s *Service) ListSources(ctx context.Context, owner, boardID int64) ([]Source, error) {
	var out []Source
	err := s.inBoard(ctx, owner, boardID, false, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT id, kind, name, status, paused, last_item_at FROM metrics.sources WHERE board_id = $1 ORDER BY id`, boardID)
		if err != nil {
			return fmt.Errorf("metrics: list sources: %w", err)
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Source, error) {
			var src Source
			err := r.Scan(&src.ID, &src.Kind, &src.Name, &src.Status, &src.Paused, &src.LastItemAt)
			return src, err
		})
		if err != nil {
			return fmt.Errorf("metrics: list sources: %w", err)
		}
		return nil
	})
	return out, err
}

// ListMetrics returns the metrics of a board of the owner: pinned first,
// then by sort and id.
func (s *Service) ListMetrics(ctx context.Context, owner, boardID int64) ([]Metric, error) {
	var out []Metric
	err := s.inBoard(ctx, owner, boardID, false, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT id, name, unit, period, pinned, sort FROM metrics.metrics WHERE board_id = $1
			ORDER BY pinned DESC, sort, id`, boardID)
		if err != nil {
			return fmt.Errorf("metrics: list metrics: %w", err)
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Metric, error) {
			var m Metric
			err := r.Scan(&m.ID, &m.Name, &m.Unit, &m.Period, &m.Pinned, &m.Sort)
			return m, err
		})
		if err != nil {
			return fmt.Errorf("metrics: list metrics: %w", err)
		}
		return nil
	})
	return out, err
}
