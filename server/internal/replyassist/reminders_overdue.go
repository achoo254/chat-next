package replyassist

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"app.local/server/internal/chat"
	"github.com/jackc/pgx/v5"
)

const (
	// overdueBatch bounds the items one pass reads; the rest wait for the
	// next pass.
	overdueBatch = 500
	// overdueShown bounds the items one message lists; the others are
	// counted.
	overdueShown = 10
	// overdueTextMax bounds an item's text in the message, in characters.
	overdueTextMax = 140
)

// overdueItem is an open item past its due time, not reminded yet.
type overdueItem struct {
	ID, Owner, ChatID int64
	Text, Name        string
	Due               time.Time
}

// RemindOverdue writes each owner one message listing their open items past
// their due time that were never reminded, and marks them reminded. Items
// of a chat the owner left or hid from AI wait: the message would carry
// work content into a chat the AI may read.
func (r *Reminders) RemindOverdue(ctx context.Context) error {
	if r.deps.Chats.SystemBot() == 0 {
		return nil
	}
	rows, err := r.s.pool.Query(ctx, `
		SELECT o.id, o.owner_id, o.chat_id, o.text, o.due_at, coalesce(nullif(p.display_name, ''), u.name, '')
		FROM contact_open_items o
		JOIN contact_profiles p ON p.owner_id = o.owner_id AND p.user_id = o.profile_user_id
		JOIN users ow ON ow.id = o.owner_id AND ow.tenant_id = $1 AND ow.deleted_at IS NULL
		LEFT JOIN users u ON u.id = o.profile_user_id
		JOIN chat_members m ON m.chat_id = o.chat_id AND m.user_id = o.owner_id AND m.left_at IS NULL AND NOT m.hidden_from_ai
		WHERE o.status = 'open' AND o.reminded_at IS NULL AND o.due_at < $2
		ORDER BY o.owner_id, o.due_at, o.id LIMIT $3`, r.s.tenantID, r.s.now(), overdueBatch)
	if err != nil {
		return fmt.Errorf("replyassist: overdue items: %w", err)
	}
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (overdueItem, error) {
		var it overdueItem
		err := row.Scan(&it.ID, &it.Owner, &it.ChatID, &it.Text, &it.Due, &it.Name)
		return it, err
	})
	if err != nil {
		return fmt.Errorf("replyassist: overdue items: %w", err)
	}
	for len(items) > 0 {
		n := 1
		for n < len(items) && items[n].Owner == items[0].Owner {
			n++
		}
		// One owner's failure does not hold back the others.
		if err := r.remindOwner(ctx, items[0].Owner, items[:n]); err != nil {
			if ctx.Err() != nil {
				return err
			}
			r.s.logger.Warn("replyassist: overdue reminder failed", "user_id", items[0].Owner, "err", err)
		}
		items = items[n:]
	}
	return nil
}

// remindOwner marks owner's items reminded and writes the message in the
// same transaction: a failed send leaves them for the next pass.
func (r *Reminders) remindOwner(ctx context.Context, owner int64, items []overdueItem) error {
	ids := make([]int64, len(items))
	for i, it := range items {
		ids[i] = it.ID
	}
	return pgx.BeginFunc(ctx, r.s.pool, func(tx pgx.Tx) error {
		// In the order everything locks several items; the update alone
		// would take them in any.
		if _, err := tx.Exec(ctx, `SELECT 1 FROM contact_open_items WHERE id = ANY($1) ORDER BY id FOR UPDATE`, ids); err != nil {
			return fmt.Errorf("replyassist: lock overdue items: %w", err)
		}
		// Items closed, put off or reminded meanwhile drop out here.
		rows, err := tx.Query(ctx, `
			UPDATE contact_open_items SET reminded_at = $2
			WHERE id = ANY($1) AND status = 'open' AND reminded_at IS NULL AND due_at < $2 RETURNING id, due_at`, ids, r.s.now())
		if err != nil {
			return fmt.Errorf("replyassist: mark reminded: %w", err)
		}
		// The due time as it is now: it may have moved since the item was read.
		marked := map[int64]time.Time{}
		var id int64
		var dueAt time.Time
		if _, err := pgx.ForEachRow(rows, []any{&id, &dueAt}, func() error {
			marked[id] = dueAt
			return nil
		}); err != nil {
			return fmt.Errorf("replyassist: mark reminded: %w", err)
		}
		if len(marked) == 0 {
			return nil
		}
		due := items[:0:0]
		// The due time is part of what caused the message: an item put off
		// and overdue again is not the message sent the first time.
		var cause []int64
		for _, it := range items {
			if at, ok := marked[it.ID]; ok {
				it.Due = at
				due = append(due, it)
				cause = append(cause, it.ID, it.Due.Unix())
			}
		}
		c, err := r.copyFor(ctx, owner)
		if err != nil {
			return err
		}
		_, err = r.deliver(ctx, owner, overdueText(c, r.deps.Origin, due), noticeRandomID("overdue", cause...))
		return err
	})
}

// overdueText is the message listing items (oldest due first).
func overdueText(c reminderCopy, origin string, items []overdueItem) string {
	var b strings.Builder
	if len(items) > 1 {
		fmt.Fprintf(&b, c.overdueHead, len(items))
		b.WriteString("\n")
	}
	for i, it := range items {
		if i == overdueShown {
			b.WriteString("\n")
			fmt.Fprintf(&b, c.overdueMore, len(items)-overdueShown)
			break
		}
		if i > 0 {
			b.WriteString("\n")
		}
		if len(items) > 1 {
			b.WriteString("• ")
		}
		fmt.Fprintf(&b, c.overdueItem, chat.Excerpt(it.Name, maxShortField), chat.Excerpt(it.Text, overdueTextMax),
			it.Due.In(saigon).Format(c.dateLayout))
		b.WriteString("\n" + origin + "/c/" + strconv.FormatInt(it.ChatID, 10))
	}
	return b.String()
}
