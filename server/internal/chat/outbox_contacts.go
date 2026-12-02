package chat

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"

	"app.local/server/internal/bridge/feature"
)

// OpContactRename is the outbox op that names a person in the owner's own contact list of
// the other app. It is about the account, not a chat: the row only rides on a synced chat
// of the account (the outbox is keyed by chat), and is sent whatever that chat's features.
const OpContactRename = "contact_rename"

// QueueContactRename queues naming person userID as name in the contact list of the
// owner's account of the other app the person belongs to, when name is not already the
// person's name in Chat. Nothing is queued for someone of no account of owner, or when the
// account has no synced chat left to carry the row. Run it in the transaction of the
// change that asks for it.
//
// The row is keyed by the person (its seq is their Chat user id), so a later name replaces
// one not sent yet.
func QueueContactRename(ctx context.Context, tx pgx.Tx, owner, userID int64, name string) error {
	if name == "" {
		return nil
	}
	var accountID, chatID int64
	var externalChat, externalUser string
	err := tx.QueryRow(ctx, `
		SELECT x.account_id, x.external_chat_id, x.chat_id, eu.external_user_id
		FROM external_users eu
		JOIN external_accounts a ON a.id = eu.account_id AND a.owner_id = $1
		JOIN users u ON u.id = eu.user_id AND u.deleted_at IS NULL AND u.name <> $3
		JOIN external_chats x ON x.account_id = eu.account_id
		JOIN chats c ON c.id = x.chat_id
		WHERE eu.user_id = $2
		-- Carried by a chat the person is in, their private chat first, so a row that fails
		-- is listed with a chat that makes sense.
		ORDER BY EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id = x.chat_id AND m.user_id = eu.user_id AND m.left_at IS NULL) DESC,
			c.type = 'private' DESC, x.id
		LIMIT 1`, owner, userID, name).Scan(&accountID, &externalChat, &chatID, &externalUser)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("chat: queue contact rename: %w", err)
	}
	body, err := json.Marshal(map[string]string{"user": externalUser, "name": name})
	if err != nil {
		return fmt.Errorf("chat: queue contact rename: %w", err)
	}
	// A name still waiting on another chat of the account is superseded by this one.
	if _, err := tx.Exec(ctx, `
		UPDATE external_outbox SET status = 'cancelled', updated_at = now()
		WHERE account_id = $1 AND op = $2 AND seq = $3 AND chat_id <> $4 AND status = 'pending'`,
		accountID, OpContactRename, userID, chatID); err != nil {
		return fmt.Errorf("chat: queue contact rename: %w", err)
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO external_outbox (account_id, external_chat_id, chat_id, seq, op, feature, payload) VALUES ($1, $2, $3, $4, $5, $6, $7)
		ON CONFLICT (chat_id, seq, op) DO UPDATE
			SET payload = EXCLUDED.payload, status = 'pending', attempts = 0, next_attempt_at = now(), last_error = '', updated_at = now()`,
		accountID, externalChat, chatID, userID, OpContactRename, string(feature.Members), body); err != nil {
		return fmt.Errorf("chat: queue contact rename: %w", err)
	}
	return nil
}
