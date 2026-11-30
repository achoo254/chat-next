package hooks

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"app.local/server/internal/chat"
	"github.com/jackc/pgx/v5"
)

// Reports a machine of an operator writes from its usage ledger and posts
// into the operators' group (owner, 29/11/2026): the daily and weekly digest
// of how AI was used, posted silently, and plan usage warnings, posted with
// a notification. The server runs no AI and keeps no key: the text is the
// machine's, checked for size only; each report ends with the machine's name
// as its owner sees it in the app (only the server knows a renamed one).
// ops_reports keeps the key of each report (never its text) so a report goes
// out once, even when two machines of one AI account see the same window
// fill.

// OpsReportKind is what a report is.
type OpsReportKind string

const (
	OpsReportDaily  OpsReportKind = "daily"
	OpsReportWeekly OpsReportKind = "weekly"
	OpsReportQuota  OpsReportKind = "quota"
)

const (
	// opsReportsPerDay bounds the reports of one machine in 24 hours.
	opsReportsPerDay = 10
	// chosenFor: a digest from the machine the owner chose keeps the other
	// machines of the owner quiet this long.
	chosenFor = 48 * time.Hour
	// opsReportRetention is how long a report's key is kept: past the
	// longest window a warning is about (7 days).
	opsReportRetention = 30 * 24 * time.Hour
)

var (
	// ErrNoOpsGroup: the tenant has no operators' group (yet) to post into.
	ErrNoOpsGroup = errors.New("hooks: no operators' group")
	// ErrTooManyOpsReports: the machine posted opsReportsPerDay reports in
	// the last 24 hours.
	ErrTooManyOpsReports = errors.New("hooks: too many reports of the machine")
)

// OpsReport is one report of a machine, its fields already checked by the
// caller (package machineapi).
type OpsReport struct {
	UserID    int64
	MachineID int64
	Kind      OpsReportKind
	Text      string
	// Key: the day or week of a digest, the account, window and reset time
	// of a warning.
	Key string
	// Chosen: a digest from the machine the owner chose to send them.
	Chosen bool
}

// storeKey is the report's key in ops_reports: a digest is the owner's, a
// warning the AI account's (whoever's machine sees it first).
func (r OpsReport) storeKey() string {
	if r.Kind == OpsReportQuota {
		return "quota:" + r.Key
	}
	return string(r.Kind) + ":" + strconv.FormatInt(r.UserID, 10) + ":" + r.Key
}

// PostOpsReport posts r into the operators' group under the name of its
// alert hook. posted is false when a report with the same key went out
// already, or for a digest of a machine that does not send them (another
// machine of the owner was chosen lately, or one registered earlier is
// still live). ErrNotOperator for anyone but an operator, ErrNoOpsGroup
// without a group, ErrTooManyOpsReports past the machine's daily budget.
func (s *Service) PostOpsReport(ctx context.Context, r OpsReport) (bool, error) {
	switch r.Kind {
	case OpsReportDaily, OpsReportWeekly, OpsReportQuota:
	default:
		return false, fmt.Errorf("hooks: unknown report kind %q", r.Kind)
	}
	ok, err := s.isOperator(ctx, r.UserID)
	if err != nil {
		return false, err
	}
	if !ok {
		return false, ErrNotOperator
	}
	if r.Kind != OpsReportQuota && !r.Chosen {
		sends, err := s.sendsDigests(ctx, r.UserID, r.MachineID)
		if err != nil || !sends {
			return false, err
		}
	}
	h, err := s.opsHook(ctx)
	if err != nil {
		return false, err
	}
	posted := false
	err = s.chat.WithIntegration(ctx, h.ChatID, func(bool) {}, func(it *chat.IntegrationTx) error {
		posted = false
		tx := it.Tx()
		var sent int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM ops_reports WHERE machine_id = $1 AND created_at > $2`,
			r.MachineID, time.Now().Add(-24*time.Hour)).Scan(&sent); err != nil {
			return fmt.Errorf("hooks: count reports: %w", err)
		}
		if sent >= opsReportsPerDay {
			return ErrTooManyOpsReports
		}
		tag, err := tx.Exec(ctx, `
			INSERT INTO ops_reports (tenant_id, key, kind, user_id, machine_id, chosen) VALUES ($1, $2, $3, $4, $5, $6)
			ON CONFLICT (tenant_id, key) DO NOTHING`,
			s.cfg.TenantID, r.storeKey(), string(r.Kind), r.UserID, r.MachineID, r.Chosen && r.Kind != OpsReportQuota)
		if err != nil {
			return fmt.Errorf("hooks: keep report key: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return nil
		}
		var name string
		if err := tx.QueryRow(ctx, `SELECT name FROM machines WHERE tenant_id = $1 AND id = $2`,
			s.cfg.TenantID, r.MachineID).Scan(&name); err != nil {
			return fmt.Errorf("hooks: machine name: %w", err)
		}
		// A digest counts this machine's work only. A warning is about the
		// account's usage on any machine; this one saw it first.
		label := "Máy"
		if r.Kind == OpsReportQuota {
			label = "Máy báo"
		}
		text := r.Text + "\n" + label + ": " + name
		// A warning notifies unless the hook posts silently; a digest never does.
		silent := r.Kind != OpsReportQuota || h.Silent
		if _, err := it.Post(ctx, chat.IntegrationMessage{Label: h.Name, Text: text, Silent: silent, HookID: h.ID}); err != nil {
			return err
		}
		posted = true
		return nil
	})
	if err != nil {
		return false, err
	}
	if posted {
		s.counters.delivered(h.ID)
	}
	return posted, nil
}

// sendsDigests reports whether machineID, not chosen by its owner, sends
// the owner's digests: no other live machine of the owner sent a chosen one
// lately, and none of the owner's live machines was registered before it.
func (s *Service) sendsDigests(ctx context.Context, userID, machineID int64) (bool, error) {
	var otherChosen bool
	var first int64
	err := s.pool.QueryRow(ctx, `
		SELECT
			EXISTS (SELECT 1 FROM ops_reports r JOIN machines m ON m.id = r.machine_id AND m.revoked_at IS NULL
				WHERE r.tenant_id = $1 AND r.user_id = $2 AND r.chosen AND r.machine_id <> $3 AND r.created_at > $4),
			COALESCE((SELECT id FROM machines WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL
				ORDER BY created_at, id LIMIT 1), 0)`,
		s.cfg.TenantID, userID, machineID, time.Now().Add(-chosenFor)).Scan(&otherChosen, &first)
	if err != nil {
		return false, fmt.Errorf("hooks: digest machine: %w", err)
	}
	return !otherChosen && first == machineID, nil
}

// opsHook is the active alert hook of the operators' group.
func (s *Service) opsHook(ctx context.Context) (*hookRow, error) {
	var id string
	err := s.pool.QueryRow(ctx, `SELECT hook_id FROM ops_alert_hooks WHERE tenant_id = $1`, s.cfg.TenantID).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNoOpsGroup
	}
	if err != nil {
		return nil, fmt.Errorf("hooks: operators' group: %w", err)
	}
	h, err := s.loadHook(ctx, s.pool, id, false)
	if err != nil {
		return nil, err
	}
	if h == nil || h.State != "active" {
		return nil, ErrNoOpsGroup
	}
	return h, nil
}
