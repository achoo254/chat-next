package replyassist

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"app.local/server/internal/chat"
	"app.local/server/internal/peoplenames"
	"github.com/jackc/pgx/v5"
)

const (
	// overdueBatch bounds the items of one message; the rest wait for the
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
	ID, ChatID int64
	Text, Name string
	Due        time.Time
	// Withheld: AI may not read it, and may read the message. The message
	// only says that there is one.
	Withheld bool
}

// claim is the items one message is about. They are locked and claimed in a
// short transaction, the message is sent outside of it, and another marks
// them reminded. A claim that was not completed in claimTime is taken
// again whole, with its batch: what is sent for a batch a second time is
// the first message again, whatever it says now, so no item ever joins one.
type claim struct {
	owner, batch int64
	items        []overdueItem
}

const (
	// claimTime is how long a claim holds, longer than deliverTimeout.
	claimTime = 2 * time.Minute
	// completeTimeout bounds marking items reminded once the message went
	// out, also when the pass is being stopped.
	completeTimeout = 10 * time.Second
)

const (
	// remindable is the condition on an item (alias o) to remind of at $2:
	// the owner is in its chat and did not hide it from AI (see
	// RemindOverdue).
	remindable = `o.status = 'open' AND o.reminded_at IS NULL AND o.due_at < $2 AND EXISTS (
		SELECT 1 FROM chat_members m JOIN chats c ON c.id = m.chat_id WHERE m.chat_id = o.chat_id AND m.user_id = o.owner_id
			AND m.left_at IS NULL AND m.banned_at IS NULL AND NOT m.hidden_from_ai AND c.deleted_at IS NULL)`
	// unclaimed: no claim counts for the item (alias o). Putting it off
	// ends its claim, also by a binary that knows none.
	unclaimed = `(o.remind_batch IS NULL OR o.remind_due_at IS DISTINCT FROM o.due_at)`
	// claimLate: the claim of the item (alias o) counts and is past its
	// time ($1, in seconds).
	claimLate = `o.reminded_at IS NULL AND o.remind_due_at = o.due_at AND o.remind_claimed_at < clock_timestamp() - make_interval(secs => $1)`
	// claimedColumns is what a claim reads of its items (alias o), as they
	// are then; cleared: the owner cleared the history since it was found.
	claimedColumns = `o.id, o.profile_user_id, o.chat_id, o.text, o.name_marks, o.name_refs, o.due_at,
		NOT EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id = o.chat_id AND m.user_id = o.owner_id
			AND m.visible_from_seq <= coalesce(o.visible_from_seq, 0))`
)

// RemindOverdue writes each owner one message listing their open items past
// their due time that were never reminded, and marks them reminded. Items
// of a chat the owner left or hid from AI wait: the message would carry
// work content into a chat the AI may read. For the same reason it says
// nothing of an item AI may not read otherwise.
func (r *Reminders) RemindOverdue(ctx context.Context) error {
	if r.deps.Chats.SystemBot() == 0 {
		return nil
	}
	// The late claims first, as they are now: one that fails below is not
	// taken again in this pass.
	rows, err := r.s.pool.Query(ctx, `
		SELECT DISTINCT o.owner_id, o.remind_batch FROM contact_open_items o
		JOIN users ow ON ow.id = o.owner_id AND ow.tenant_id = $2 AND ow.deleted_at IS NULL
		WHERE o.remind_batch IS NOT NULL AND `+claimLate+` ORDER BY o.remind_batch`, claimTime.Seconds(), r.s.tenantID)
	if err != nil {
		return fmt.Errorf("replyassist: late reminders: %w", err)
	}
	late, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (claim, error) {
		var c claim
		err := row.Scan(&c.owner, &c.batch)
		return c, err
	})
	if err != nil {
		return fmt.Errorf("replyassist: late reminders: %w", err)
	}
	for _, c := range late {
		if err := r.remind(ctx, c.owner, func(tx pgx.Tx) (claim, error) { return r.claimAgain(ctx, tx, c.owner, c.batch) }); err != nil {
			return err
		}
	}
	rows, err = r.s.pool.Query(ctx, `
		SELECT DISTINCT o.owner_id FROM contact_open_items o
		JOIN users ow ON ow.id = o.owner_id AND ow.tenant_id = $1 AND ow.deleted_at IS NULL
		WHERE `+unclaimed+` AND `+remindable+` ORDER BY o.owner_id`, r.s.tenantID, r.s.now())
	if err != nil {
		return fmt.Errorf("replyassist: overdue items: %w", err)
	}
	owners, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return fmt.Errorf("replyassist: overdue items: %w", err)
	}
	for _, owner := range owners {
		if err := r.remindOwner(ctx, owner); err != nil {
			return err
		}
	}
	return nil
}

// remindOwner reminds owner of the items no claim holds.
func (r *Reminders) remindOwner(ctx context.Context, owner int64) error {
	return r.remind(ctx, owner, func(tx pgx.Tx) (claim, error) { return r.claimNew(ctx, tx, owner) })
}

// remind sends the message of what take claims. A failure is logged, so
// that it does not hold back the others, and left to a later pass; the error
// is only that of ctx.
func (r *Reminders) remind(ctx context.Context, owner int64, take func(tx pgx.Tx) (claim, error)) error {
	err := func() error {
		var c claim
		if err := r.s.retryDeadlock(ctx, func(tx pgx.Tx) (err error) {
			c, err = take(tx)
			return err
		}); err != nil || len(c.items) == 0 {
			return err
		}
		text, err := r.copyFor(ctx, owner)
		if err != nil {
			return err
		}
		if _, err := r.deliver(ctx, owner, overdueText(text, r.deps.Origin, c.items), noticeRandomID("overdue-batch", owner, c.batch)); err != nil {
			return err
		}
		return r.complete(ctx, c)
	}()
	if err != nil {
		if ctx.Err() != nil {
			return err
		}
		r.s.logger.Warn("replyassist: overdue reminder failed", "user_id", owner, "err", err)
	}
	return nil
}

// claimNew claims up to overdueBatch items of owner no claim holds. Every
// condition is read again once they are locked: what was waited for may
// have changed them, or hidden their chat.
func (r *Reminders) claimNew(ctx context.Context, tx pgx.Tx, owner int64) (claim, error) {
	c := claim{owner: owner}
	rows, err := tx.Query(ctx, `
		SELECT o.id FROM contact_open_items o WHERE o.owner_id = $1 AND `+unclaimed+` AND `+remindable+`
		ORDER BY o.id LIMIT $3 FOR UPDATE OF o`, owner, r.s.now(), overdueBatch)
	if err != nil {
		return c, fmt.Errorf("replyassist: lock overdue items: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil || len(ids) == 0 {
		return c, err
	}
	if err := tx.QueryRow(ctx, `SELECT nextval('contact_open_items_remind_batch_seq')`).Scan(&c.batch); err != nil {
		return c, fmt.Errorf("replyassist: reminder batch: %w", err)
	}
	// updated_at stays: it says when an item was last changed.
	rows, err = tx.Query(ctx, `
		UPDATE contact_open_items o SET remind_batch = $3, remind_claimed_at = clock_timestamp(), remind_due_at = o.due_at
		WHERE o.id = ANY($1) AND `+unclaimed+` AND `+remindable+` RETURNING `+claimedColumns, ids, r.s.now(), c.batch)
	if err != nil {
		return c, fmt.Errorf("replyassist: claim overdue items: %w", err)
	}
	c.items, err = r.claimed(ctx, tx, owner, rows)
	return c, err
}

// claimAgain takes a late claim again: all of it, or nothing when it was
// completed or taken meanwhile. Items that need no reminder any more leave
// it. The due times it was made for stay with it: an item put off since is
// not what its message may have said.
func (r *Reminders) claimAgain(ctx context.Context, tx pgx.Tx, owner, batch int64) (claim, error) {
	c := claim{owner: owner, batch: batch}
	// Every row of the batch, whatever its state, and none skipped: one left
	// out would be marked reminded by no message, or stay claimed.
	rows, err := tx.Query(ctx, `
		SELECT o.id, coalesce(`+claimLate+`, false) FROM contact_open_items o
		WHERE o.owner_id = $2 AND o.remind_batch = $3 ORDER BY o.id FOR UPDATE OF o`, claimTime.Seconds(), owner, batch)
	if err != nil {
		return c, fmt.Errorf("replyassist: lock late reminder: %w", err)
	}
	var ids []int64
	var id int64
	var isLate, late bool
	if _, err := pgx.ForEachRow(rows, []any{&id, &isLate}, func() error {
		ids, late = append(ids, id), late || isLate
		return nil
	}); err != nil || !late {
		return c, err
	}
	if _, err := tx.Exec(ctx, `
		UPDATE contact_open_items o SET remind_batch = NULL, remind_claimed_at = NULL, remind_due_at = NULL
		WHERE o.id = ANY($1) AND NOT coalesce(o.remind_due_at = o.due_at AND `+remindable+`, false)`, ids, r.s.now()); err != nil {
		return c, fmt.Errorf("replyassist: leave late reminder: %w", err)
	}
	rows, err = tx.Query(ctx, `
		UPDATE contact_open_items o SET remind_claimed_at = clock_timestamp()
		WHERE o.id = ANY($1) AND o.remind_batch = $2 RETURNING `+claimedColumns, ids, batch)
	if err != nil {
		return c, fmt.Errorf("replyassist: claim late reminder: %w", err)
	}
	c.items, err = r.claimed(ctx, tx, owner, rows)
	return c, err
}

// claimed reads claimedColumns, oldest due first, with the names of now.
func (r *Reminders) claimed(ctx context.Context, tx pgx.Tx, owner int64, rows pgx.Rows) ([]overdueItem, error) {
	type row struct {
		overdueItem
		naming
		person int64
	}
	list, err := pgx.CollectRows(rows, func(cr pgx.CollectableRow) (row, error) {
		var it row
		err := cr.Scan(&it.ID, &it.person, &it.ChatID, &it.Text, &it.Marks, &it.Refs, &it.Due, &it.Withheld)
		return it, err
	})
	if err != nil {
		return nil, fmt.Errorf("replyassist: claimed items: %w", err)
	}
	var people, shown []int64
	for _, it := range list {
		people = append(append(people, it.person), it.people(it.Text)...)
		shown = append(append(shown, it.person), it.marked(it.Text)...)
	}
	// No chat: the AI may read the message while it works on any.
	allowed, err := r.s.nameableForAI(ctx, tx, owner, 0, union(people))
	if err != nil {
		return nil, err
	}
	names, err := peoplenames.Load(ctx, tx, r.s.tenantID, owner, shown)
	if err != nil {
		return nil, err
	}
	out := make([]overdueItem, len(list))
	for i, it := range list {
		if it.Withheld || !allowed[it.person] || !allowed.all(it.people(it.Text)) {
			out[i] = overdueItem{ID: it.ID, Due: it.Due, Withheld: true}
			continue
		}
		out[i] = it.overdueItem
		out[i].Name, out[i].Text = names.Of(it.person), it.show(it.Text, names)
	}
	slices.SortFunc(out, func(a, b overdueItem) int { return cmp.Or(a.Due.Compare(b.Due), cmp.Compare(a.ID, b.ID)) })
	return out, nil
}

// complete marks the items of c reminded, but not one put off since the
// claim. It goes on when the pass is being stopped: the message is out.
func (r *Reminders) complete(ctx context.Context, c claim) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), completeTimeout)
	defer cancel()
	ids := make([]int64, len(c.items))
	for i, it := range c.items {
		ids[i] = it.ID
	}
	return r.s.retryDeadlock(ctx, func(tx pgx.Tx) error {
		// In the order everything locks several items; the update alone
		// would take them in any.
		if _, err := tx.Exec(ctx, `SELECT 1 FROM contact_open_items WHERE id = ANY($1) ORDER BY id FOR UPDATE`, ids); err != nil {
			return fmt.Errorf("replyassist: lock reminded items: %w", err)
		}
		if _, err := tx.Exec(ctx, `
			UPDATE contact_open_items SET reminded_at = $3, remind_batch = NULL, remind_claimed_at = NULL, remind_due_at = NULL
			WHERE id = ANY($1) AND remind_batch = $2 AND remind_due_at = due_at AND reminded_at IS NULL`,
			ids, c.batch, r.s.now()); err != nil {
			return fmt.Errorf("replyassist: mark reminded: %w", err)
		}
		return nil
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
		if it.Withheld {
			fmt.Fprintf(&b, c.overdueWithheld, it.Due.In(saigon).Format(c.dateLayout))
			b.WriteString("\n" + origin + "/contacts")
			continue
		}
		fmt.Fprintf(&b, c.overdueItem, chat.Excerpt(it.Name, maxShortField), chat.Excerpt(it.Text, overdueTextMax),
			it.Due.In(saigon).Format(c.dateLayout))
		b.WriteString("\n" + origin + "/c/" + strconv.FormatInt(it.ChatID, 10))
	}
	return b.String()
}
