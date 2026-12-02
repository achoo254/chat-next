package engine

import (
	"context"
	"fmt"

	"app.local/server/internal/bridge"
	"github.com/jackc/pgx/v5"
)

// recordOwnPhone records, once per connection, a keyed hash of the number the account was
// verified with in the other app as the phone number of the account owner, so people can find
// the owner by it. It is the only source of a user's number: a number a person types would
// prove nothing. A failure other than a wait the other app asked for is logged and tried
// again at the next connection.
func (r *runner) recordOwnPhone(ctx context.Context) error {
	if r.ownPhoneDone {
		return nil
	}
	reader, ok := r.adapter.(bridge.OwnPhoneReader)
	if !ok || r.e.db.phones == nil {
		r.ownPhoneDone = true
		return nil
	}
	raw, err := reader.OwnPhone(ctx, r.acct)
	if err != nil {
		if ctx.Err() != nil || isWait(err) {
			return err
		}
		r.ownPhoneDone = true
		r.logger.Warn("reading the account's own phone number failed; it is tried again at the next connection", "reason", err.Error())
		return nil
	}
	r.ownPhoneDone = true
	hash, ok := r.e.db.phones.Hash(raw)
	if !ok {
		return nil
	}
	// A number belongs to whoever verified it last: someone else who held it (a number that
	// changed hands, an account connected by another user) is no longer found by it.
	err = pgx.BeginFunc(ctx, r.e.db.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `UPDATE users SET phone_hmac = NULL WHERE phone_hmac = $2 AND id <> $1`, r.account.OwnerID, hash); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `
			UPDATE users SET phone_hmac = $2 WHERE id = $1 AND deleted_at IS NULL AND phone_hmac IS DISTINCT FROM $2`,
			r.account.OwnerID, hash)
		return err
	})
	if err != nil {
		return fmt.Errorf("bridge: record own phone: %w", err)
	}
	return nil
}

// forgetOwnPhone stops the owner of an account that is going away being found by the
// number it gave them, unless another of their accounts is still connected: that one
// recorded its own number, and gives it again at its next connection.
func forgetOwnPhone(ctx context.Context, q querier, owner, account int64) error {
	if _, err := q.Exec(ctx, `
		UPDATE users SET phone_hmac = NULL WHERE id = $1 AND phone_hmac IS NOT NULL
		AND NOT EXISTS (SELECT 1 FROM external_accounts WHERE owner_id = $1 AND id <> $2 AND status = 'active')`,
		owner, account); err != nil {
		return fmt.Errorf("bridge: forget own phone: %w", err)
	}
	return nil
}
