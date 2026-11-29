package store

import (
	"context"
	"fmt"
	"time"
)

// inboxChosenFor: a machine that sent a digest its owner chose it for
// (ops_reports.chosen) in this time levels the owner's chats.
const inboxChosenFor = 48 * time.Hour

// InboxTriageMachine reports whether userID of tenantID keeps "Xếp hộp thư
// bằng AI" on (advisor_profiles.inbox_triage) and which one of their
// machines levels their chats: the one the user chose for the usage digests
// in the last 2 days (the newest such digest), otherwise the earliest
// registered machine that was not removed, as the digests pick one. machineID
// is 0 without a live machine.
func (s *Store) InboxTriageMachine(ctx context.Context, tenantID string, userID int64) (on bool, machineID int64, err error) {
	err = s.pool.QueryRow(ctx, `
		SELECT
			coalesce((SELECT inbox_triage FROM advisor_profiles WHERE user_id = $2), false),
			coalesce(
				(SELECT r.machine_id FROM ops_reports r JOIN machines m ON m.id = r.machine_id AND m.revoked_at IS NULL
					WHERE r.tenant_id = $1 AND r.user_id = $2 AND r.chosen AND r.created_at > $3
					ORDER BY r.created_at DESC LIMIT 1),
				(SELECT id FROM machines WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL
					ORDER BY created_at, id LIMIT 1),
				0)`,
		tenantID, userID, time.Now().Add(-inboxChosenFor)).Scan(&on, &machineID)
	if err != nil {
		return false, 0, fmt.Errorf("store: inbox triage machine: %w", err)
	}
	return on, machineID, nil
}
