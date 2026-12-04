// Package metrics keeps the metric boards of a user (MetricsService, ADR
// 0036): boards, their sources, templates, metrics and the values read for
// each period, in schema metrics. No other package queries those tables.
//
// Every query goes through the owner: a board is reachable only by
// boards.owner_id = the caller (ownedBoard), and anything below a board only
// through its board. A board of someone else is "not found", never "exists
// but not yours".
//
// The feature is off unless the server runs with METRICS_ENABLED, and then
// only for the accounts of METRICS_OWNER_IDS (an empty list lets nobody in):
// every method answers ErrDisabled to anyone else.
package metrics

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Bounds checked before anything is written.
const (
	// MaxBoards is how many boards one owner keeps.
	MaxBoards = 50
	// MaxNameRunes bounds a board name (the column allows 80 characters).
	MaxNameRunes = 80
	// opKeep is how long an operation id answers its first result.
	opKeep = 7 * 24 * time.Hour
)

// Errors of the rules; package rpc maps them to code words.
var (
	// ErrDisabled: the feature is off, or the caller is not allowed in.
	ErrDisabled = errors.New("metrics: metric boards are not turned on for this account")
	// ErrNotFound: no such board of the caller.
	ErrNotFound = errors.New("metrics: board not found")
	// ErrLimit: the caller keeps MaxBoards boards.
	ErrLimit = errors.New("metrics: too many boards")
	// ErrOpReused: the operation id was used for another request.
	ErrOpReused = errors.New("metrics: operation id used for another request")
	// ErrInvalid wraps a request field out of its bounds.
	ErrInvalid = errors.New("metrics: invalid request")
)

func invalid(msg string) error { return fmt.Errorf("%w: %s", ErrInvalid, msg) }

// querier is a pool or a transaction.
type querier interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// Config configures the Service.
type Config struct {
	// Owners are the accounts allowed to use metric boards
	// (METRICS_OWNER_IDS); empty lets nobody in.
	Owners []int64
}

// Service holds the metric boards. It exists only while METRICS_ENABLED is
// set.
type Service struct {
	pool   *pgxpool.Pool
	owners []int64
	// adapters by source kind.
	adapters map[string]Adapter
	// kick wakes the source reader (Kick).
	kick chan struct{}
	now  func() time.Time
	// notifier pushes new alerts (SetAlertNotifier); nil sends none.
	notifier AlertNotifier
	// files reads the uploads of file sources (SetFiles); nil: Chat keeps
	// no files and file sources cannot take a version.
	files FileStore
	// tenantID is the tenant of the file store and of the webhooks.
	tenantID string
	// hook is set by EnableWebhooks; nil: webhook sources cannot be made.
	hook *webhookConfig
	// docs and chat take analyses (SetAnalysisOutputs); nil: none.
	docs   AnalysisDocs
	chat   AnalysisChat
	logger *slog.Logger
}

// New returns the service.
func New(pool *pgxpool.Pool, cfg Config) (*Service, error) {
	if pool == nil {
		return nil, errors.New("metrics: pool is required")
	}
	for _, id := range cfg.Owners {
		if id <= 0 {
			return nil, errors.New("metrics: owner ids must be positive")
		}
	}
	return &Service{
		pool: pool, owners: slices.Clone(cfg.Owners),
		adapters: map[string]Adapter{"chat": chatAdapter{}, "webhook": pushAdapter{"webhook"}, "manual": pushAdapter{"manual"}},
		kick:     make(chan struct{}, 1),
		now:      time.Now,
	}, nil
}

// Enabled reports whether userID may use metric boards. A nil Service (the
// feature off) lets nobody in.
func (s *Service) Enabled(userID int64) bool {
	return s != nil && userID > 0 && slices.Contains(s.owners, userID)
}

// check is the gate of every method.
func (s *Service) check(userID int64) error {
	if !s.Enabled(userID) {
		return ErrDisabled
	}
	return nil
}

// ownedBoard checks, inside q, that boardID is a board of owner, locking
// its row for update when lock is set (a write below the board) or for
// share otherwise. Every query on a board or what hangs off it runs after
// it in the same transaction.
func ownedBoard(ctx context.Context, q querier, owner, boardID int64, lock bool) error {
	if boardID <= 0 {
		return ErrNotFound
	}
	mode := "FOR SHARE"
	if lock {
		mode = "FOR UPDATE"
	}
	var id int64
	err := q.QueryRow(ctx, `SELECT id FROM metrics.boards WHERE id = $1 AND owner_id = $2 `+mode, boardID, owner).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return fmt.Errorf("metrics: load board: %w", err)
	}
	return nil
}

// inBoard runs fn in a transaction after ownedBoard.
func (s *Service) inBoard(ctx context.Context, owner, boardID int64, lock bool, fn func(tx pgx.Tx) error) error {
	if err := s.check(owner); err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := ownedBoard(ctx, tx, owner, boardID, lock); err != nil {
			return err
		}
		return fn(tx)
	})
}

// EraseOwner deletes every board of an account being erased, and with them
// everything below (foreign keys cascade), plus its operation ids. It runs
// in the erasure's transaction (privacy.Erase), whether or not the feature
// is on, so boards made while it was on never outlive the account.
func EraseOwner(ctx context.Context, tx pgx.Tx, ownerID int64) error {
	if _, err := tx.Exec(ctx, `DELETE FROM metrics.boards WHERE owner_id = $1`, ownerID); err != nil {
		return fmt.Errorf("metrics: erase boards: %w", err)
	}
	if _, err := tx.Exec(ctx, `DELETE FROM metrics.operations WHERE owner_id = $1`, ownerID); err != nil {
		return fmt.Errorf("metrics: erase operations: %w", err)
	}
	return nil
}

// cleanName trims a name and checks it: 1 to MaxNameRunes characters, no
// control characters.
func cleanName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if !utf8.ValidString(name) {
		return "", invalid("name must be valid UTF-8")
	}
	n := utf8.RuneCountInString(name)
	if n == 0 || n > MaxNameRunes {
		return "", invalid(fmt.Sprintf("name must be 1 to %d characters", MaxNameRunes))
	}
	if strings.IndexFunc(name, unicode.IsControl) >= 0 {
		return "", invalid("name must not hold control characters")
	}
	return name, nil
}

var opIDPattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

// once runs do at most once per operation id of the owner, inside tx: the
// same id again returns the stored result, and an id sent with another
// request fails with ErrOpReused. Without an id, do just runs. Ids older
// than opKeep are forgotten.
func once[Req, Res any](ctx context.Context, tx pgx.Tx, owner int64, opID, kind string, req Req, do func() (Res, error)) (Res, error) {
	var zero Res
	if opID == "" {
		return do()
	}
	if !opIDPattern.MatchString(opID) {
		return zero, invalid("operation id must be 1 to 128 letters, digits or . _ : -")
	}
	body, err := json.Marshal(req)
	if err != nil {
		return zero, fmt.Errorf("metrics: operation request: %w", err)
	}
	hash := sha256.Sum256(append([]byte(kind+"\n"), body...))
	if _, err := tx.Exec(ctx, `DELETE FROM metrics.operations WHERE owner_id = $1 AND created_at < $2`,
		owner, time.Now().Add(-opKeep)); err != nil {
		return zero, fmt.Errorf("metrics: operation: %w", err)
	}
	tag, err := tx.Exec(ctx, `
		INSERT INTO metrics.operations (owner_id, op_id, kind, request_hash) VALUES ($1, $2, $3, $4)
		ON CONFLICT (owner_id, op_id) DO NOTHING`, owner, opID, kind, hash[:])
	if err != nil {
		return zero, fmt.Errorf("metrics: operation: %w", err)
	}
	if tag.RowsAffected() == 0 {
		var storedKind string
		var storedHash, result []byte
		if err := tx.QueryRow(ctx, `SELECT kind, request_hash, result FROM metrics.operations WHERE owner_id = $1 AND op_id = $2`,
			owner, opID).Scan(&storedKind, &storedHash, &result); err != nil {
			return zero, fmt.Errorf("metrics: operation: %w", err)
		}
		if storedKind != kind || string(storedHash) != string(hash[:]) || result == nil {
			return zero, ErrOpReused
		}
		var res Res
		if err := json.Unmarshal(result, &res); err != nil {
			return zero, fmt.Errorf("metrics: operation result: %w", err)
		}
		return res, nil
	}
	res, err := do()
	if err != nil {
		return zero, err
	}
	out, err := json.Marshal(res)
	if err != nil {
		return zero, fmt.Errorf("metrics: operation result: %w", err)
	}
	if _, err := tx.Exec(ctx, `UPDATE metrics.operations SET result = $3 WHERE owner_id = $1 AND op_id = $2`, owner, opID, out); err != nil {
		return zero, fmt.Errorf("metrics: operation result: %w", err)
	}
	return res, nil
}
