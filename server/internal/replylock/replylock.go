// Package replylock takes the locks of the reply assistant's rows in their
// one order, for the packages that write or remove them: the owner's lock,
// the chat, its member row, then the profiles by person. It stands apart so that
// package bridge and package privacy need not import package replyassist.
package replylock

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// Owner takes owner's lock until tx ends: their profile and chat settings
// changes are decided one at a time. Take it before any row: never
// in a trigger, which runs with rows already locked.
func Owner(ctx context.Context, tx pgx.Tx, owner int64) error {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('replyassist:' || $1::bigint, 0))`, owner); err != nil {
		return fmt.Errorf("replylock: owner: %w", err)
	}
	return nil
}

// Erasing takes owner's lock, then all their profiles, before tx erases
// users: erasing a person removes the owner's profile of them (a trigger),
// one person after the other in no known order. It must be the first
// statement of tx.
func Erasing(ctx context.Context, tx pgx.Tx, owner int64) error {
	if err := Owner(ctx, tx, owner); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `SELECT 1 FROM contact_profiles WHERE owner_id = $1 ORDER BY user_id FOR UPDATE`, owner); err != nil {
		return fmt.Errorf("replylock: profiles: %w", err)
	}
	return nil
}
