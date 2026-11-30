package replyassist

import (
	"context"
	"errors"
	"fmt"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"github.com/jackc/pgx/v5"
)

const (
	// maxOpenPerProfile bounds the open items of one person.
	maxOpenPerProfile = 100
	// maxDueAt bounds a due time (2100-01-01 UTC).
	maxDueAt = 4_102_444_800
)

const itemColumns = `o.id, o.profile_user_id, o.chat_id, o.text, o.direction, o.due_at, o.status,
	coalesce(o.source_analysis_id, 0), o.reminded_at, o.created_at, o.updated_at`

func scanItem(row pgx.CollectableRow) (*appv1.OpenItem, error) {
	var it appv1.OpenItem
	var direction, status string
	var due, reminded *time.Time
	var created, updated time.Time
	if err := row.Scan(&it.Id, &it.ProfileUserId, &it.ChatId, &it.Text, &direction, &due, &status,
		&it.SourceAnalysisId, &reminded, &created, &updated); err != nil {
		return nil, err
	}
	it.Direction, it.Status = reverse(directionNames, direction), reverse(statusNames, status)
	it.DueAt, it.RemindedAt, it.CreatedAt, it.UpdatedAt = unixOrZero(due), unixOrZero(reminded), created.Unix(), updated.Unix()
	return &it, nil
}

// listItems lists the items matching where (over alias o), oldest due
// first, then oldest.
func listItems(ctx context.Context, q querier, where string, limit int, args ...any) ([]*appv1.OpenItem, error) {
	args = append(args, limit)
	rows, err := q.Query(ctx, `
		SELECT `+itemColumns+` FROM contact_open_items o WHERE `+where+`
		ORDER BY o.due_at NULLS LAST, o.created_at, o.id LIMIT $`+fmt.Sprint(len(args)), args...)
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
	return listItems(ctx, s.pool, `o.owner_id = $1 AND ($2 = 0 OR o.profile_user_id = $2)
		AND (o.status = 'open' OR ($3 AND o.updated_at > now() - interval '30 days'))`, 200, owner, profileUserID, includeClosed)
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
	rows, err := s.pool.Query(ctx, `
		UPDATE contact_open_items o SET
			status = CASE WHEN $3 = '' THEN o.status ELSE $3 END,
			text = coalesce($4, o.text),
			due_at = CASE WHEN $5 THEN $6::timestamptz ELSE o.due_at END,
			reminded_at = CASE WHEN $5 AND o.due_at IS DISTINCT FROM $6::timestamptz THEN NULL ELSE o.reminded_at END,
			updated_at = now()
		WHERE o.id = $1 AND o.owner_id = $2
		RETURNING `+itemColumns,
		m.GetId(), owner, status, text, m.DueAt != nil, timeOrNil(m.GetDueAt()))
	if err != nil {
		return nil, fmt.Errorf("replyassist: update open item: %w", err)
	}
	item, err := pgx.CollectExactlyOneRow(rows, scanItem)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrOpenItemNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("replyassist: update open item: %w", err)
	}
	s.profileChanged(ctx, owner, item.GetProfileUserId())
	return item, nil
}

// addFoundItem adds an item an analysis found, for a Telegram person owner
// keeps a profile of who is in the chat, unless it is out of its bounds, an
// item of theirs in the chat that is open or was closed in the last 30 days
// has the same text (a later run reads the same messages again), or they
// hold maxOpenPerProfile open items; added reports whether it was. The
// profile must still be the one of incarnation; a changed one will do.
func addFoundItem(ctx context.Context, q querier, owner, chatID, analysisID, incarnation int64, f *appv1.FoundOpenItem) (bool, error) {
	text, ok := cleanText(f.GetText(), maxItemText, true)
	direction, okDir := directionNames[f.GetDirection()]
	if !ok || text == "" || !okDir || f.GetDueAt() < 0 || f.GetDueAt() > maxDueAt {
		return false, nil
	}
	tag, err := q.Exec(ctx, `
		INSERT INTO contact_open_items (owner_id, profile_user_id, chat_id, text, direction, due_at, source_analysis_id)
		SELECT $1::bigint, p.user_id, $3::bigint, $4::text, $5::text, $6::timestamptz, $7::bigint FROM contact_profiles p
		WHERE p.owner_id = $1 AND p.user_id = $2 AND p.app = 'telegram' AND p.incarnation = $9
			AND EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id = $3 AND m.user_id = $2 AND m.left_at IS NULL)
			AND NOT EXISTS (SELECT 1 FROM contact_open_items o WHERE o.owner_id = $1 AND o.profile_user_id = $2
				AND o.chat_id = $3 AND o.text = $4
				AND (o.status = 'open' OR o.updated_at > now() - interval '30 days'))
			AND (SELECT count(*) FROM contact_open_items o WHERE o.owner_id = $1 AND o.profile_user_id = $2 AND o.status = 'open') < $8`,
		owner, f.GetUserId(), chatID, text, direction, timeOrNil(f.GetDueAt()), analysisID, maxOpenPerProfile, incarnation)
	if err != nil {
		return false, fmt.Errorf("replyassist: add open item: %w", err)
	}
	return tag.RowsAffected() > 0, nil
}
