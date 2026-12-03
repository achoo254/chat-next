package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"app.local/server/internal/bridge"
)

// doContactRename names a person in the owner's own contact list of the other app, as the
// owner named them in a contact profile, then gives the person that name in Chat: the other
// app shows them by it from now on, so the next sight of them keeps it.
func (r *runner) doContactRename(ctx context.Context, h *outboxRow) error {
	db := r.e.db
	renamer, ok := r.adapter.(bridge.ContactRenamer)
	if !ok {
		return db.setOutbox(ctx, []int64{h.ID}, "failed", "contact_rename_unsupported: this app cannot name a contact from Chat", time.Time{})
	}
	if err := db.startSendingState(ctx, h); err != nil {
		return err
	}
	var p struct {
		User string `json:"user"`
		Name string `json:"name"`
	}
	if err := json.Unmarshal(h.Payload, &p); err != nil || p.User == "" || strings.TrimSpace(p.Name) == "" {
		return db.setOutbox(ctx, []int64{h.ID}, "failed", "bad payload", time.Time{})
	}
	if err := renamer.RenameContact(ctx, r.acct, h.ExternalChat, p.User, p.Name); err != nil {
		// Who it was about, for the account's problems: the Chat user, not only the other app's id.
		return r.settleCall(ctx, []*outboxRow{h}, fmt.Errorf("naming user %d %q: %w", h.Seq, p.Name, err))
	}
	if err := db.renamePuppet(ctx, r.account.ID, r.account.OwnerID, p.User, cleanName(p.Name)); err != nil {
		return err
	}
	return db.setOutbox(ctx, []int64{h.ID}, "sent", "", time.Time{})
}

// renamePuppet gives the puppet user of a person of the account name, and tells the owner's
// clients. A Chat user who is not a puppet is never renamed from here.
func (d *db) renamePuppet(ctx context.Context, accountID, owner int64, participant, name string) error {
	var id int64
	err := d.pool.QueryRow(ctx, `
		UPDATE users u SET name = $3, updated_at = now() FROM external_users x
		WHERE x.account_id = $1 AND x.external_user_id = $2 AND u.id = x.user_id
			AND u.deleted_at IS NULL AND u.external_source IS NOT NULL AND u.name <> $3
		RETURNING u.id`, accountID, participant, name).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("bridge: rename puppet: %w", err)
	}
	if d.people != nil {
		d.people.changed(owner, id)
	}
	return nil
}
