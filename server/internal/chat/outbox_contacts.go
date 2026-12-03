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
// Its seq is the person's Chat user id, so each person has one row per carrying chat.
const OpContactRename = "contact_rename"

// ErrNoCarrierChat: the account has no synced chat left to carry a contact name, so it
// cannot be queued. Nothing is wrong with the change that asked for it.
var ErrNoCarrierChat = errors.New("chat: no synced chat of the account to carry the contact name")

// openContactRename is the statuses of a contact name row that is not done with: waiting,
// or failed and listed for the owner to retry.
const openContactRename = `('pending', 'failed', 'unknown')`

// QueueContactRename queues naming person userID as name in the contact list of the
// owner's account of the other app the person belongs to. Run it in the transaction of
// the change that asks for it.
//
// A name that is the person's name in Chat already (or empty) queues nothing and takes
// back a name still waiting or failed for them. The same name failing already is not queued
// again (the owner retries it from the account's problems). A newer name replaces one not
// sent yet, wherever it waits. Nothing is queued for someone of no connected account of
// owner; ErrNoCarrierChat when the account has no synced chat to carry the row.
func QueueContactRename(ctx context.Context, tx pgx.Tx, owner, userID int64, name string) error {
	var accountID int64
	var externalUser, current string
	err := tx.QueryRow(ctx, `
		SELECT eu.account_id, eu.external_user_id, u.name
		FROM external_users eu
		JOIN external_accounts a ON a.id = eu.account_id AND a.owner_id = $1 AND a.status <> 'stopped'
		JOIN users u ON u.id = eu.user_id AND u.deleted_at IS NULL
		WHERE eu.user_id = $2`, owner, userID).Scan(&accountID, &externalUser, &current)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("chat: queue contact rename: person: %w", err)
	}
	if name == "" || name == current {
		// A different name in flight would leave the person under it once it lands: the name
		// they have now is queued behind it instead.
		var inFlight bool
		if err := tx.QueryRow(ctx, `
			SELECT EXISTS (SELECT 1 FROM external_outbox
				WHERE account_id = $1 AND op = $2 AND seq = $3 AND status = 'sending' AND payload->>'name' <> $4)`,
			accountID, OpContactRename, userID, current).Scan(&inFlight); err != nil {
			return fmt.Errorf("chat: queue contact rename: in flight: %w", err)
		}
		if inFlight && name != "" {
			return queueContactRename(ctx, tx, accountID, userID, externalUser, name)
		}
		if _, err := tx.Exec(ctx, `
			UPDATE external_outbox SET status = 'cancelled', updated_at = now()
			WHERE account_id = $1 AND op = $2 AND seq = $3 AND status IN `+openContactRename,
			accountID, OpContactRename, userID); err != nil {
			return fmt.Errorf("chat: queue contact rename: take back: %w", err)
		}
		return nil
	}
	var failedAlready bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM external_outbox
			WHERE account_id = $1 AND op = $2 AND seq = $3 AND status = 'failed' AND payload->>'name' = $4)`,
		accountID, OpContactRename, userID, name).Scan(&failedAlready); err != nil {
		return fmt.Errorf("chat: queue contact rename: failed already: %w", err)
	}
	if failedAlready {
		return nil
	}
	return queueContactRename(ctx, tx, accountID, userID, externalUser, name)
}

// queueContactRename puts name for person userID (externalUser in account accountID) on
// the chat that carries their contact name, replacing a name not sent yet wherever it waits.
func queueContactRename(ctx context.Context, tx pgx.Tx, accountID, userID int64, externalUser, name string) error {
	externalChat, chatID, ok, err := contactRenameCarrier(ctx, tx, accountID, userID, 0)
	if err != nil {
		return err
	}
	if !ok {
		return ErrNoCarrierChat
	}
	body, err := json.Marshal(map[string]string{"user": externalUser, "name": name})
	if err != nil {
		return fmt.Errorf("chat: queue contact rename: %w", err)
	}
	// A name still waiting or failed on another chat of the account is superseded by this one.
	if _, err := tx.Exec(ctx, `
		UPDATE external_outbox SET status = 'cancelled', updated_at = now()
		WHERE account_id = $1 AND op = $2 AND seq = $3 AND chat_id <> $4 AND status IN `+openContactRename,
		accountID, OpContactRename, userID, chatID); err != nil {
		return fmt.Errorf("chat: queue contact rename: supersede: %w", err)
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

// contactRenameCarrier picks the synced chat of the account that carries person userID's
// contact name, other than chat except: one the person is in, their private chat first, so
// a row that fails is listed with a chat that makes sense; then the oldest synced chat.
// The link is share-locked until the transaction ends, so unlinking that chat waits for
// the row and moves it (moveContactRenames) instead of the row pointing at a chat gone.
func contactRenameCarrier(ctx context.Context, tx pgx.Tx, accountID, userID, except int64) (externalChat string, chatID int64, ok bool, err error) {
	err = tx.QueryRow(ctx, `
		SELECT x.external_chat_id, x.chat_id FROM external_chats x JOIN chats c ON c.id = x.chat_id
		WHERE x.account_id = $1 AND x.chat_id <> $3
		ORDER BY EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id = x.chat_id AND m.user_id = $2 AND m.left_at IS NULL) DESC,
			c.type = 'private' DESC, x.id
		LIMIT 1 FOR SHARE OF x`, accountID, userID, except).Scan(&externalChat, &chatID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", 0, false, nil
	}
	if err != nil {
		return "", 0, false, fmt.Errorf("chat: contact rename carrier: %w", err)
	}
	return externalChat, chatID, true, nil
}

// moveContactRenames moves the contact names not done with that ride on a chat about to be
// unlinked to another synced chat of the account, so they are not deleted with the link.
// It returns the people whose name had no other chat to go to (their row goes with the link).
func moveContactRenames(ctx context.Context, tx pgx.Tx, chatID int64) ([]int64, error) {
	rows, err := tx.Query(ctx, `
		SELECT id, account_id, seq FROM external_outbox
		WHERE chat_id = $1 AND op = $2 AND status IN ('pending', 'sending', 'failed', 'unknown') ORDER BY id`, chatID, OpContactRename)
	if err != nil {
		return nil, fmt.Errorf("chat: contact names of the chat: %w", err)
	}
	type row struct{ id, account, person int64 }
	open, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
		var o row
		return o, r.Scan(&o.id, &o.account, &o.person)
	})
	if err != nil {
		return nil, fmt.Errorf("chat: contact names of the chat: %w", err)
	}
	var stranded []int64
	for _, o := range open {
		externalChat, target, ok, err := contactRenameCarrier(ctx, tx, o.account, o.person, chatID)
		if err != nil {
			return nil, err
		}
		if !ok {
			stranded = append(stranded, o.person)
			continue
		}
		// A row of the person already on the target is done with (an open one would have
		// superseded this one): it makes way.
		if _, err := tx.Exec(ctx, `DELETE FROM external_outbox WHERE chat_id = $1 AND seq = $2 AND op = $3 AND id <> $4`,
			target, o.person, OpContactRename, o.id); err != nil {
			return nil, fmt.Errorf("chat: move contact name: %w", err)
		}
		if _, err := tx.Exec(ctx, `UPDATE external_outbox SET external_chat_id = $2, chat_id = $3, updated_at = now() WHERE id = $1`,
			o.id, externalChat, target); err != nil {
			return nil, fmt.Errorf("chat: move contact name: %w", err)
		}
	}
	return stranded, nil
}
