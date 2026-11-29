package store

import (
	"context"
	"fmt"
	"time"
)

// inboxChosenFor: a machine that sent a digest its owner chose it for
// (ops_reports.chosen) in this time levels the owner's chats.
const inboxChosenFor = 48 * time.Hour

// InboxTriage is what a user keeps of "Xếp hộp thư bằng AI".
type InboxTriage struct {
	// On is the switch (advisor_profiles.inbox_triage).
	On bool
	// Since is when the switch was last turned on (zero while off): the
	// machine weighs only messages written since.
	Since time.Time
	// MachineID is the one machine of the user that levels their chats: the
	// one the user chose for the usage digests in the last 2 days (the newest
	// such digest), otherwise the earliest registered machine that was not
	// removed, as the digests pick one; 0 without a live machine.
	MachineID int64
}

// InboxTriageMachine reads the inbox switch of userID of tenantID and the
// machine that sorts their chats.
func (s *Store) InboxTriageMachine(ctx context.Context, tenantID string, userID int64) (InboxTriage, error) {
	var out InboxTriage
	var since *time.Time
	err := s.pool.QueryRow(ctx, `
		SELECT
			coalesce((SELECT inbox_triage FROM advisor_profiles WHERE user_id = $2), false),
			(SELECT inbox_triage_at FROM advisor_profiles WHERE user_id = $2 AND inbox_triage),
			coalesce(
				(SELECT r.machine_id FROM ops_reports r JOIN machines m ON m.id = r.machine_id AND m.revoked_at IS NULL
					WHERE r.tenant_id = $1 AND r.user_id = $2 AND r.chosen AND r.created_at > $3
					ORDER BY r.created_at DESC LIMIT 1),
				(SELECT id FROM machines WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL
					ORDER BY created_at, id LIMIT 1),
				0)`,
		tenantID, userID, time.Now().Add(-inboxChosenFor)).Scan(&out.On, &since, &out.MachineID)
	if err != nil {
		return InboxTriage{}, fmt.Errorf("store: inbox triage machine: %w", err)
	}
	if since != nil {
		out.Since = *since
	}
	return out, nil
}
