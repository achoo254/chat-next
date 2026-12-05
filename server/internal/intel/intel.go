// Package intel keeps the security news the owner's tunelo machine reads in
// the owner's Telegram groups and judges relevant (ADR 0037, 0039; kept in
// Chat since ADR 0040), in schema intel. No other package queries its table.
//
// The machine hands items over (AddItems, through the MCP tool
// intel_add_items); the server checks the bounds and the thresholds again and
// decides the band itself, so a machine cannot make an unverified or merely
// interesting item hot. The web lists, marks read and deletes them
// (IntelService); the owner's AI reads them back through two read-only MCP
// tools that never change the read mark.
//
// Every query goes through the owner: an item of someone else is "not
// found", never "exists but not yours". The feature is off unless the server
// runs with INTEL_ENABLED, and then only for the accounts of INTEL_OWNER_IDS
// (an empty list lets nobody in): every method answers ErrDisabled to anyone
// else.
//
// The text of an item was written by strangers. It is sealed at rest with
// package sealbox (Chat has no other column encryption), bound to the owner
// and the item key, and never logged.
package intel

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strconv"
	"time"

	"app.local/server/internal/push"
	"app.local/server/internal/sealbox"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// textPurpose is the sealbox purpose of the item texts.
const textPurpose = "intel item text"

// Errors of the rules; package rpc and chatmcp map them to code words.
var (
	// ErrDisabled: the feature is off, or the caller is not allowed in.
	ErrDisabled = errors.New("intel: security news is not turned on for this account")
	// ErrNotFound: no such item of the caller.
	ErrNotFound = errors.New("intel: item not found")
	// ErrInvalid wraps a request field out of its bounds.
	ErrInvalid = errors.New("intel: invalid request")
)

func invalid(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalid, fmt.Sprintf(format, args...))
}

// querier is a pool or a transaction.
type querier interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// HotNotifier tells the owner that hot news waits (push.Service): one
// general line and a link to the news page, never the news itself.
type HotNotifier interface {
	NotifyIntelHot(ctx context.Context, userID int64, n push.IntelHotNotice) (int, error)
}

// Config configures the Service.
type Config struct {
	// Owners are the accounts allowed to use the security news
	// (INTEL_OWNER_IDS); empty lets nobody in.
	Owners []int64
	// SessionKey (at least 32 bytes) seals the texts; SessionKeyPrevious
	// still opens texts sealed before a key rotation.
	SessionKey         []byte
	SessionKeyPrevious []byte
}

// Service holds the security news. It exists only while INTEL_ENABLED is
// set.
type Service struct {
	pool   *pgxpool.Pool
	owners []int64
	box    *sealbox.Box
	// notifier pushes "hot news waits" (SetHotNotifier); nil sends none.
	notifier HotNotifier
	logger   *slog.Logger
	now      func() time.Time
}

// New returns the service.
func New(pool *pgxpool.Pool, cfg Config, logger *slog.Logger) (*Service, error) {
	if pool == nil || logger == nil {
		return nil, errors.New("intel: pool and logger are required")
	}
	for _, id := range cfg.Owners {
		if id <= 0 {
			return nil, errors.New("intel: owner ids must be positive")
		}
	}
	box, err := NewTextBox(cfg.SessionKey, cfg.SessionKeyPrevious)
	if err != nil {
		return nil, err
	}
	return &Service{pool: pool, owners: slices.Clone(cfg.Owners), box: box, logger: logger, now: time.Now}, nil
}

// NewTextBox returns the box that seals and opens item texts.
func NewTextBox(sessionKey, previousKey []byte) (*sealbox.Box, error) {
	var previous [][]byte
	if len(previousKey) > 0 {
		previous = append(previous, previousKey)
	}
	box, err := sealbox.New(sessionKey, textPurpose, previous...)
	if err != nil {
		return nil, fmt.Errorf("intel: text key: %w", err)
	}
	return box, nil
}

// textAAD binds a sealed text to its owner and item key: a row copied to
// another owner or key does not open.
func textAAD(owner int64, key string) []byte {
	return []byte("intel-item:" + strconv.FormatInt(owner, 10) + ":" + key)
}

// SetHotNotifier connects the "hot news waits" pushes.
func (s *Service) SetHotNotifier(n HotNotifier) {
	s.notifier = n
}

// Enabled reports whether userID may use the security news. A nil Service
// (the feature off) lets nobody in.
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

// EraseOwner deletes every item of an account being erased. It runs in the
// erasure's transaction (privacy.Erase), whether or not the feature is on,
// so items kept while it was on never outlive the account.
func EraseOwner(ctx context.Context, tx pgx.Tx, ownerID int64) error {
	if _, err := tx.Exec(ctx, `DELETE FROM intel.items WHERE owner_id = $1`, ownerID); err != nil {
		return fmt.Errorf("intel: erase items: %w", err)
	}
	return nil
}
