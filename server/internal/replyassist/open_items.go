package replyassist

import (
	"context"
	"errors"
	"fmt"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/peoplenames"
	"github.com/jackc/pgx/v5"
)

const (
	// maxOpenPerProfile bounds the open items of one person.
	maxOpenPerProfile = 100
	// maxDueAt bounds a due time (2100-01-01 UTC).
	maxDueAt = 4_102_444_800
)

const itemColumns = `o.id, o.profile_user_id, o.chat_id, o.text, o.direction, o.due_at, o.status,
	coalesce(o.source_analysis_id, 0), o.reminded_at, o.created_at, o.updated_at, o.closed_at, o.name_marks, o.name_refs`

// Orders of a list of items.
const (
	byDue    = `o.due_at NULLS LAST, o.created_at, o.id`
	byClosed = `o.closed_at DESC, o.id DESC`
)

func scanItem(row pgx.CollectableRow) (storedItem, error) {
	var it appv1.OpenItem
	var n naming
	var direction, status string
	var due, reminded, closed *time.Time
	var created, updated time.Time
	if err := row.Scan(&it.Id, &it.ProfileUserId, &it.ChatId, &it.Text, &direction, &due, &status,
		&it.SourceAnalysisId, &reminded, &created, &updated, &closed, &n.Marks, &n.Refs); err != nil {
		return storedItem{}, err
	}
	it.Direction, it.Status = reverse(directionNames, direction), reverse(statusNames, status)
	it.DueAt, it.RemindedAt, it.CreatedAt, it.UpdatedAt = unixOrZero(due), unixOrZero(reminded), created.Unix(), updated.Unix()
	it.ClosedAt = unixOrZero(closed)
	return storedItem{OpenItem: &it, naming: n}, nil
}

// listItems lists the items matching where (over alias o) in order.
func listItems(ctx context.Context, q querier, where, order string, limit int, args ...any) ([]storedItem, error) {
	args = append(args, limit)
	rows, err := q.Query(ctx, `
		SELECT `+itemColumns+` FROM contact_open_items o WHERE `+where+`
		ORDER BY `+order+` LIMIT $`+fmt.Sprint(len(args)), args...)
	if err != nil {
		return nil, fmt.Errorf("replyassist: list open items: %w", err)
	}
	items, err := pgx.CollectRows(rows, scanItem)
	if err != nil {
		return nil, fmt.Errorf("replyassist: list open items: %w", err)
	}
	return items, nil
}

// ListOpenItems lists owner's open items (of one person when
// profileUserID > 0), with those closed in the last 30 days when
// includeClosed.
func (s *Service) ListOpenItems(ctx context.Context, owner, profileUserID int64, includeClosed bool) ([]*appv1.OpenItem, error) {
	var out []*appv1.OpenItem
	err := pgx.BeginTxFunc(ctx, s.pool, readOnly, func(tx pgx.Tx) error {
		stored, err := listItems(ctx, tx, `o.owner_id = $1 AND ($2 = 0 OR o.profile_user_id = $2)
			AND (o.status = 'open' OR ($3 AND o.updated_at > now() - interval '30 days'))`, byDue, 200, owner, profileUserID, includeClosed)
		if err != nil {
			return err
		}
		if _, err := s.showNames(ctx, tx, owner, nil, stored, nil); err != nil {
			return err
		}
		out = openItems(stored)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// UpdateOpenItem changes the status, text or due time of owner's item. A
// new due time is reminded anew.
func (s *Service) UpdateOpenItem(ctx context.Context, owner int64, m *appv1.UpdateOpenItemRequest) (*appv1.OpenItem, error) {
	status := ""
	if m.GetStatus() != appv1.OpenItemStatus_OPEN_ITEM_STATUS_UNSPECIFIED {
		var ok bool
		if status, ok = statusNames[m.GetStatus()]; !ok {
			return nil, invalid("status must be OPEN, DONE or DISMISSED")
		}
	}
	var text *string
	if m.Text != nil {
		t, ok := cleanText(m.GetText(), maxItemText, true)
		if !ok || t == "" {
			return nil, invalid("text must be 1 to 500 characters")
		}
		text = &t
	}
	if m.DueAt != nil && (m.GetDueAt() < 0 || m.GetDueAt() > maxDueAt) {
		return nil, invalid("due_at must be Unix seconds before the year 2100, or 0")
	}
	var item storedItem
	err := s.inTx(ctx, owner, func(tx pgx.Tx) error {
		// Locked before its marks are read, so none is lost to another write.
		var old naming
		var stored string
		err := tx.QueryRow(ctx, `SELECT text, name_marks, name_refs FROM contact_open_items WHERE id = $1 AND owner_id = $2 FOR UPDATE`,
			m.GetId(), owner).Scan(&stored, &old.Marks, &old.Refs)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrOpenItemNotFound
		}
		if err != nil {
			return fmt.Errorf("replyassist: lock open item: %w", err)
		}
		text, named := text, naming{Marks: old.Marks, Refs: union(old.Refs)}
		if text != nil {
			names, err := peoplenames.Load(ctx, tx, s.tenantID, owner, old.marked(stored))
			if err != nil {
				return err
			}
			if old.Marks && *text == old.show(stored, names) {
				text = nil // what was shown, sent back: the marks stay
			} else {
				named = old.edited(stored)
			}
		}
		rows, err := tx.Query(ctx, `
			UPDATE contact_open_items o SET
				status = CASE WHEN $3 = '' THEN o.status ELSE $3 END,
				text = coalesce($4, o.text), name_marks = $7, name_refs = $8,
				due_at = CASE WHEN $5 THEN $6::timestamptz ELSE o.due_at END,
				reminded_at = CASE WHEN $5 AND o.due_at IS DISTINCT FROM $6::timestamptz THEN NULL ELSE o.reminded_at END,
				closed_at = CASE WHEN $3 = '' THEN o.closed_at WHEN $3 = 'open' THEN NULL WHEN o.status = 'open' THEN now() ELSE o.closed_at END,
				updated_at = now()
			WHERE o.id = $1 AND o.owner_id = $2
			RETURNING `+itemColumns,
			m.GetId(), owner, status, text, m.DueAt != nil, timeOrNil(m.GetDueAt()), named.Marks, named.Refs)
		if err != nil {
			return fmt.Errorf("replyassist: update open item: %w", err)
		}
		if item, err = pgx.CollectExactlyOneRow(rows, scanItem); err != nil {
			return fmt.Errorf("replyassist: update open item: %w", err)
		}
		_, err = s.showNames(ctx, tx, owner, nil, []storedItem{item}, nil)
		return err
	})
	if err != nil {
		return nil, err
	}
	s.profileChanged(ctx, owner, item.GetProfileUserId())
	return item.OpenItem, nil
}
