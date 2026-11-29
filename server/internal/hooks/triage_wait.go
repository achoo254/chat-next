package hooks

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/hooks/format"
	"connectrpc.com/connect"
	"github.com/jackc/pgx/v5"
	"google.golang.org/protobuf/encoding/protojson"
)

// The server keeps no TypeSafe key: a new alert group of the operators'
// group that is not critical waits in alert_triage_waiting. A machine of the
// operator lists the waiting alerts (only what Jev reads), asks Jev with
// the account's key and sends the level back (package machineapi). The
// worker posts a waiting alert as soon as its level arrived, or by its
// severity label once the wait is over.

const (
	// alertWait is how long a new alert waits for a machine's level.
	alertWait = 30 * time.Second
	// waitTick is how often the worker looks for alerts whose wait ended.
	waitTick = 2 * time.Second
	// waitGiveUp: a waiting alert that still cannot be posted after this
	// long (a broken chat) is dropped, logged.
	waitGiveUp = 10 * time.Minute
	// waitBatch bounds the alerts posted in one round of the worker.
	waitBatch = 50
	// triageListMax bounds the alerts one machine gets in one list.
	triageListMax = 20
)

// ErrNotOperator: the caller is neither the tenant's owner nor the owner of
// the operators' group.
var ErrNotOperator = errors.New("hooks: not an operator")

// WaitingAlert is a waiting alert as a machine sees it: an opaque id and
// what Jev reads, nothing else.
type WaitingAlert struct {
	ID    int64
	Alert format.AlertInfo
}

// storedNotification is the parsed message of a waiting alert.
type storedNotification struct {
	Text           string            `json:"text"`
	Entities       []json.RawMessage `json:"entities,omitempty"`
	Buttons        [][]format.Button `json:"buttons,omitempty"`
	Silent         bool              `json:"silent,omitempty"`
	IdempotencyKey string            `json:"idempotency_key,omitempty"`
	GroupKey       string            `json:"group_key"`
	Status         string            `json:"status,omitempty"`
	SourceTime     time.Time         `json:"source_time"`
	Priority       string            `json:"priority,omitempty"`
}

func encodeNotification(n *format.Notification) ([]byte, error) {
	out := storedNotification{
		Text: n.Text, Buttons: n.Buttons, Silent: n.Silent, IdempotencyKey: n.IdempotencyKey, GroupKey: n.GroupKey,
		Status: n.Status, SourceTime: n.SourceTime, Priority: n.Priority,
	}
	for _, e := range n.Entities {
		b, err := protojson.Marshal(e)
		if err != nil {
			return nil, fmt.Errorf("hooks: encode entity: %w", err)
		}
		out.Entities = append(out.Entities, b)
	}
	return json.Marshal(out)
}

func decodeNotification(raw []byte, alert format.AlertInfo) (*format.Notification, error) {
	var in storedNotification
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, fmt.Errorf("hooks: decode waiting alert: %w", err)
	}
	n := &format.Notification{
		Text: in.Text, Buttons: in.Buttons, Silent: in.Silent, IdempotencyKey: in.IdempotencyKey, GroupKey: in.GroupKey,
		Status: in.Status, SourceTime: in.SourceTime, Priority: in.Priority, Alert: &alert,
	}
	for _, b := range in.Entities {
		e := &appv1.MessageEntity{}
		if err := protojson.Unmarshal(b, e); err != nil {
			return nil, fmt.Errorf("hooks: decode entity: %w", err)
		}
		n.Entities = append(n.Entities, e)
	}
	return n, nil
}

// wait keeps n as the newest notification of its waiting group (an older
// update never replaces a newer one).
func (s *Service) wait(ctx context.Context, h *hookRow, n *format.Notification) error {
	alert, err := json.Marshal(n.Alert)
	if err != nil {
		return fmt.Errorf("hooks: encode alert: %w", err)
	}
	note, err := encodeNotification(n)
	if err != nil {
		return err
	}
	var sourceTime *time.Time
	if !n.SourceTime.IsZero() {
		sourceTime = &n.SourceTime
	}
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO alert_triage_waiting (hook_id, group_key, alert, notification, source_ts) VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (hook_id, group_key) DO UPDATE SET alert = excluded.alert, notification = excluded.notification,
			source_ts = excluded.source_ts, version = alert_triage_waiting.version + 1
		WHERE excluded.source_ts IS NULL OR alert_triage_waiting.source_ts IS NULL
			OR excluded.source_ts >= alert_triage_waiting.source_ts`,
		h.ID, n.GroupKey, alert, note, sourceTime); err != nil {
		return fmt.Errorf("hooks: keep waiting alert: %w", err)
	}
	return nil
}

// isOperator reports whether userID is the tenant's owner (the first
// operator) or the owner of the operators' group.
func (s *Service) isOperator(ctx context.Context, userID int64) (bool, error) {
	if ops := s.chat.Config().Operators; len(ops) > 0 && ops[0] == userID {
		return true, nil
	}
	var one int
	err := s.pool.QueryRow(ctx, `
		SELECT 1 FROM ops_alert_hooks o
		JOIN incoming_hooks h ON h.id = o.hook_id
		JOIN chat_members m ON m.chat_id = h.chat_id
		WHERE o.tenant_id = $1 AND m.user_id = $2 AND m.role = 'owner' AND m.left_at IS NULL`,
		s.cfg.TenantID, userID).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("hooks: operator check: %w", err)
	}
	return true, nil
}

// AlertsToTriage lists the alerts still waiting for a level, oldest first,
// for a machine of userID; ErrNotOperator for anyone but an operator.
func (s *Service) AlertsToTriage(ctx context.Context, userID int64) ([]WaitingAlert, error) {
	ok, err := s.isOperator(ctx, userID)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, ErrNotOperator
	}
	rows, err := s.pool.Query(ctx, `
		SELECT w.id, w.alert FROM alert_triage_waiting w JOIN ops_alert_hooks o ON o.hook_id = w.hook_id
		WHERE o.tenant_id = $1 AND w.level IS NULL AND w.received_at > $2
		ORDER BY w.id LIMIT $3`, s.cfg.TenantID, time.Now().Add(-s.waitFor), triageListMax)
	if err != nil {
		return nil, fmt.Errorf("hooks: list waiting alerts: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (WaitingAlert, error) {
		var w WaitingAlert
		var raw []byte
		if err := r.Scan(&w.ID, &raw); err != nil {
			return w, err
		}
		return w, json.Unmarshal(raw, &w.Alert)
	})
	if err != nil {
		return nil, fmt.Errorf("hooks: list waiting alerts: %w", err)
	}
	return out, nil
}

// SubmitAlertLevel records Jev's level for waiting alert id, sent by a
// machine of userID, and wakes the worker. applied is false when the alert
// no longer waits for one.
func (s *Service) SubmitAlertLevel(ctx context.Context, userID, id int64, level Level, sure float64) (bool, error) {
	if !level.Valid() || sure < 0 || sure > 1 {
		return false, errors.New("hooks: invalid level or probability")
	}
	ok, err := s.isOperator(ctx, userID)
	if err != nil {
		return false, err
	}
	if !ok {
		return false, ErrNotOperator
	}
	tag, err := s.pool.Exec(ctx, `
		UPDATE alert_triage_waiting w SET level = $2, sure = $3 FROM ops_alert_hooks o
		WHERE w.id = $1 AND o.hook_id = w.hook_id AND o.tenant_id = $4 AND w.level IS NULL`,
		id, string(level), sure, s.cfg.TenantID)
	if err != nil {
		return false, fmt.Errorf("hooks: store alert level: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return false, nil
	}
	select {
	case s.waitKick <- struct{}{}:
	default:
	}
	return true, nil
}

// waitingRow is a waiting alert ready to post.
type waitingRow struct {
	ID         int64
	HookID     string
	Alert      []byte
	Note       []byte
	Version    int
	Level      *string
	Sure       *float64
	ReceivedAt time.Time
}

// postWaiting posts the waiting alerts that got a level or whose wait is
// over.
func (s *Service) postWaiting(ctx context.Context) error {
	rows, err := s.pool.Query(ctx, `
		SELECT id, hook_id, alert, notification, version, level, sure, received_at FROM alert_triage_waiting
		WHERE level IS NOT NULL OR received_at <= $1
		ORDER BY id LIMIT $2`, time.Now().Add(-s.waitFor), waitBatch)
	if err != nil {
		return fmt.Errorf("hooks: read waiting alerts: %w", err)
	}
	list, err := pgx.CollectRows(rows, pgx.RowToStructByPos[waitingRow])
	if err != nil {
		return fmt.Errorf("hooks: read waiting alerts: %w", err)
	}
	for _, w := range list {
		if err := s.postWaitingOne(ctx, w); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if time.Since(w.ReceivedAt) < waitGiveUp {
				s.logger.Warn("waiting alert not posted; retrying", "hook_id", w.HookID, "err", err)
				continue
			}
			s.logger.Error("waiting alert dropped after retries", "hook_id", w.HookID, "err", err)
		}
		if _, err := s.pool.Exec(ctx, `DELETE FROM alert_triage_waiting WHERE id = $1 AND version = $2`, w.ID, w.Version); err != nil {
			return fmt.Errorf("hooks: drop waiting alert: %w", err)
		}
	}
	return nil
}

// postWaitingOne levels and posts one waiting alert. A hook that is gone,
// off, or whose chat is gone drops the alert (nil error), as a direct post
// would refuse it.
func (s *Service) postWaitingOne(ctx context.Context, w waitingRow) error {
	h, err := s.loadHook(ctx, s.pool, w.HookID, false)
	if err != nil {
		return err
	}
	if h == nil {
		return nil
	}
	var alert format.AlertInfo
	if err := json.Unmarshal(w.Alert, &alert); err != nil {
		return fmt.Errorf("hooks: decode waiting alert: %w", err)
	}
	n, err := decodeNotification(w.Note, alert)
	if err != nil {
		return err
	}
	level, decidedBy, known, err := s.knownLevel(ctx, h.ID, n.GroupKey)
	if err != nil {
		return err
	}
	if !known {
		pick, sure, pickErr := Level(""), 0.0, errNoPick
		if w.Level != nil {
			pick, pickErr = Level(*w.Level), nil
			if w.Sure != nil {
				sure = *w.Sure
			}
		}
		level, decidedBy = Decide(alert, pick, sure, pickErr)
	}
	post, err := s.applyLevel(ctx, h, n, level, decidedBy)
	if err != nil || !post {
		return err
	}
	_, err = s.deliver(ctx, h, n)
	switch {
	case err == nil:
		return nil
	case errors.Is(err, errHookOff), connect.CodeOf(err) == connect.CodeNotFound, connect.CodeOf(err) == connect.CodeInvalidArgument:
		s.counters.failed(h.ID, "waiting_alert_refused")
		s.logger.Warn("waiting alert refused by the chat; dropped", "hook_id", h.ID, "err", err)
		return nil
	}
	return err
}

// forgetWaiting drops the waiting row of a group that was just posted
// directly (it turned critical, or got its level meanwhile).
func (s *Service) forgetWaiting(ctx context.Context, hookID, groupKey string) error {
	if _, err := s.pool.Exec(ctx, `DELETE FROM alert_triage_waiting WHERE hook_id = $1 AND group_key = $2`, hookID, groupKey); err != nil {
		return fmt.Errorf("hooks: drop waiting alert: %w", err)
	}
	return nil
}
