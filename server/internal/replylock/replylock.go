// Package replylock takes the locks of the reply assistant's rows in their
// one order, for the packages that write or remove them: the owner's lock,
// the chat, its member row, the run, what it was handed, the analyses, the
// profiles by person, then the open items by id. It stands apart so that
// package bridge and package privacy need not import package replyassist.
package replylock

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// Owner takes owner's lock until tx ends: their runs, caps, results and
// profile changes are decided one at a time. Take it before any row: never
// in a trigger, which runs with rows already locked.
func Owner(ctx context.Context, tx pgx.Tx, owner int64) error {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('replyassist:' || $1::bigint, 0))`, owner); err != nil {
		return fmt.Errorf("replylock: owner: %w", err)
	}
	return nil
}

// Erasing takes owner's lock, then all their profiles and open items, before
// tx erases users: erasing a person removes the owner's profile of them with
// its items (triggers), one person after the other in no known order. It
// must be the first statement of tx.
func Erasing(ctx context.Context, tx pgx.Tx, owner int64) error {
	if err := Owner(ctx, tx, owner); err != nil {
		return err
	}
	for _, sql := range []string{
		`SELECT 1 FROM contact_profiles WHERE owner_id = $1 ORDER BY user_id FOR UPDATE`,
		`SELECT 1 FROM contact_open_items WHERE owner_id = $1 ORDER BY id FOR UPDATE`,
	} {
		if _, err := tx.Exec(ctx, sql, owner); err != nil {
			return fmt.Errorf("replylock: profiles and items: %w", err)
		}
	}
	return nil
}
