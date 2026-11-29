package hooks

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"app.local/server/internal/chat"
	"app.local/server/internal/hooks/format"
	"github.com/jackc/pgx/v5"
)

// Triage of the alerts posted into the operators' group (owner, 28/11/2026):
// each alert group gets a level once, kept in alert_triage. Urgent posts
// with a notification, watch posts silently, minor is not posted on its own
// and goes into one silent digest an hour. Only hooks of the operators'
// group are triaged, so no other chat's alerts are ever sent to Jev.

// Level is how much an alert group needs the operator now.
type Level string

const (
	LevelUrgent Level = "urgent"
	LevelWatch  Level = "watch"
	LevelMinor  Level = "minor"
)

// Who decided a level, kept with it.
const (
	decidedByLabel    = "label"
	decidedByJev      = "jev"
	decidedByFallback = "fallback"
)

const (
	// jevSureMin: below it a Jev pick other than urgent counts as watch.
	jevSureMin = 0.6
	// jevTimeout bounds the call inside the hook request's own deadline.
	jevTimeout = 6 * time.Second
	// digestEvery is the time between two digests of minor alerts.
	digestEvery = time.Hour
	// digestShownMax bounds the groups listed in one digest.
	digestShownMax = 20
)

// Judge picks the level of an alert group; Sure is the probability of the
// pick. An error falls back to the severity label.
type Judge interface {
	Level(ctx context.Context, alert format.AlertInfo) (Level, float64, error)
}

// Decide is the triage policy: the critical label always wins; otherwise
// Jev's pick when it is sure enough (an unsure pick is watch), or the
// label alone when Jev is not set up or fails.
func Decide(alert format.AlertInfo, pick Level, sure float64, jevErr error) (Level, string) {
	if alert.Severity == "critical" {
		return LevelUrgent, decidedByLabel
	}
	if jevErr == nil && pick != "" {
		if pick == LevelUrgent || sure >= jevSureMin {
			return pick, decidedByJev
		}
		return LevelWatch, decidedByJev
	}
	if alert.Severity == "warning" {
		return LevelWatch, decidedByFallback
	}
	return LevelMinor, decidedByFallback
}

// levelLine is the line added under a posted alert.
func levelLine(level Level, decidedBy string) string {
	word := map[Level]string{LevelUrgent: "🔴 Mức: gấp", LevelWatch: "🟠 Mức: theo dõi (không rung)"}[level]
	if decidedBy == decidedByJev {
		return word + " · Jev xếp"
	}
	return word
}

// inOpsGroup reports whether chatID is the tenant's operators' group.
func (s *Service) inOpsGroup(ctx context.Context, chatID int64) (bool, error) {
	var one int
	err := s.pool.QueryRow(ctx, `
		SELECT 1 FROM ops_alert_hooks o JOIN incoming_hooks h ON h.id = o.hook_id
		WHERE o.tenant_id = $1 AND h.chat_id = $2`, s.cfg.TenantID, chatID).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("hooks: operators' group: %w", err)
	}
	return true, nil
}

// triage levels an alert group of the operators' group and marks the
// notification to match. post is false for a minor group: it waits for the
// hourly digest instead of a message of its own.
func (s *Service) triage(ctx context.Context, h *hookRow, n *format.Notification) (post bool, err error) {
	if n.Alert == nil || n.GroupKey == "" {
		return true, nil
	}
	ops, err := s.inOpsGroup(ctx, h.ChatID)
	if err != nil || !ops {
		return true, err
	}
	var level Level
	var decidedBy string
	err = s.pool.QueryRow(ctx, `SELECT level, decided_by FROM alert_triage WHERE hook_id = $1 AND group_key = $2`,
		h.ID, n.GroupKey).Scan(&level, &decidedBy)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		level, decidedBy = s.decide(ctx, *n.Alert)
	case err != nil:
		return true, fmt.Errorf("hooks: read triage: %w", err)
	}
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO alert_triage (hook_id, group_key, level, decided_by, name, summary, status, pending)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
		ON CONFLICT (hook_id, group_key) DO UPDATE SET name = excluded.name, summary = excluded.summary,
			status = excluded.status, updated_at = now(),
			pending = alert_triage.pending OR (excluded.pending AND alert_triage.status <> excluded.status)`,
		h.ID, n.GroupKey, string(level), decidedBy, n.Alert.Name, n.Alert.Summary, n.Status, level == LevelMinor); err != nil {
		return true, fmt.Errorf("hooks: store triage: %w", err)
	}
	if level == LevelMinor {
		return false, nil
	}
	n.Silent = n.Silent || level == LevelWatch
	line := "\n\n" + levelLine(level, decidedBy)
	if s.opts.MaxLength <= 0 || utf8.RuneCountInString(n.Text)+utf8.RuneCountInString(line) <= s.opts.MaxLength {
		n.Text += line
	}
	return true, nil
}

// decide asks Jev when it is set up; any failure falls back to the label.
func (s *Service) decide(ctx context.Context, alert format.AlertInfo) (Level, string) {
	if alert.Severity == "critical" || s.judge == nil {
		return Decide(alert, "", 0, errors.New("no judge"))
	}
	ctx, cancel := context.WithTimeout(ctx, jevTimeout)
	defer cancel()
	pick, sure, err := s.judge.Level(ctx, alert)
	if err != nil {
		s.logger.Warn("alert triage: Jev failed, using the severity label", "err", err)
	}
	return Decide(alert, pick, sure, err)
}

// DigestRow is one minor group waiting for the digest.
type DigestRow struct {
	GroupKey string
	Name     string
	Summary  string
	Status   string
	At       time.Time
}

// DigestText is the hourly message of minor alerts; "" when there is none.
func DigestText(rows []DigestRow, loc *time.Location, maxLength int) string {
	if len(rows) == 0 {
		return ""
	}
	var b strings.Builder
	fmt.Fprintf(&b, "🟡 Cảnh báo nhẹ trong giờ qua (%d), không cần xử lý ngay:", len(rows))
	for i, r := range rows {
		if i == digestShownMax {
			fmt.Fprintf(&b, "\n… và %d cảnh báo khác", len(rows)-digestShownMax)
			break
		}
		state := "đang có"
		if r.Status == "resolved" {
			state = "đã ổn"
		}
		fmt.Fprintf(&b, "\n• %s %s (%s)", r.At.In(loc).Format("15:04"), r.Name, state)
		if r.Summary != "" {
			b.WriteString(": " + r.Summary)
		}
	}
	text := b.String()
	if maxLength > 0 && utf8.RuneCountInString(text) > maxLength {
		runes := []rune(text)
		text = string(runes[:maxLength-1]) + "…"
	}
	return text
}

// postMinorDigests posts, for each hook with minor groups changed since the
// last digest, one silent message listing them, and clears their pending
// mark in the same transaction.
func (s *Service) postMinorDigests(ctx context.Context) error {
	rows, err := s.pool.Query(ctx, `SELECT DISTINCT hook_id FROM alert_triage WHERE pending`)
	if err != nil {
		return fmt.Errorf("hooks: pending digests: %w", err)
	}
	hookIDs, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return fmt.Errorf("hooks: pending digests: %w", err)
	}
	for _, id := range hookIDs {
		if err := s.postMinorDigest(ctx, id); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) postMinorDigest(ctx context.Context, hookID string) error {
	h, err := s.loadHook(ctx, s.pool, hookID, false)
	if err != nil || h == nil {
		return err
	}
	return s.chat.WithIntegration(ctx, h.ChatID, func(bool) {}, func(it *chat.IntegrationTx) error {
		tx := it.Tx()
		rows, err := tx.Query(ctx, `
			SELECT group_key, name, summary, status, updated_at FROM alert_triage
			WHERE hook_id = $1 AND pending ORDER BY updated_at FOR UPDATE`, hookID)
		if err != nil {
			return fmt.Errorf("hooks: read digest: %w", err)
		}
		list, err := pgx.CollectRows(rows, pgx.RowToStructByPos[DigestRow])
		if err != nil {
			return fmt.Errorf("hooks: read digest: %w", err)
		}
		text := DigestText(list, alertLocation, s.opts.MaxLength)
		if text == "" {
			return nil
		}
		if h.State == "active" {
			if _, err := it.Post(ctx, chat.IntegrationMessage{Label: h.Name, Text: text, Silent: true, HookID: h.ID}); err != nil {
				return err
			}
		}
		keys := make([]string, len(list))
		for i, r := range list {
			keys[i] = r.GroupKey
		}
		if _, err := tx.Exec(ctx, `UPDATE alert_triage SET pending = false WHERE hook_id = $1 AND group_key = ANY($2)`,
			hookID, keys); err != nil {
			return fmt.Errorf("hooks: clear digest: %w", err)
		}
		return nil
	})
}
