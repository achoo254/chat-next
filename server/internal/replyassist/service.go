// Package replyassist keeps the profiles of a user's Telegram and Zalo
// contacts and the user's AI instructions per chat (ReplyAssistantService),
// and what of the profiles a chat's AI panel may read (ChatProfilesForAI):
// the AI fields only where AI working on that chat may be told of everyone
// they name, and never from a chat the owner hides from AI.
//
// The server never runs an AI and keeps no key. Data lifecycle (hiding a
// chat from AI, leaving or clearing it, erasing an account) is enforced by
// database triggers, so every path that changes a membership honours it.
package replyassist

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"app.local/server/internal/replylock"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// announceTimeout bounds telling the owner's sessions about a change.
const announceTimeout = 5 * time.Second

// Announcer tells the owner's sessions that something changed
// (chat.Service).
type Announcer interface {
	AnnounceChatAnalysis(ctx context.Context, userID, chatID int64) error
	AnnounceContactProfile(ctx context.Context, userID, profileUserID int64) error
}

// querier is a pool or a transaction.
type querier interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// Service holds the profiles and the chats' instructions.
type Service struct {
	pool     *pgxpool.Pool
	tenantID string
	announce Announcer
	logger   *slog.Logger
}

// New returns the service of tenantID.
func New(pool *pgxpool.Pool, tenantID string, announce Announcer, logger *slog.Logger) (*Service, error) {
	if pool == nil || announce == nil || logger == nil || tenantID == "" {
		return nil, errors.New("replyassist: missing dependency")
	}
	return &Service{pool: pool, tenantID: tenantID, announce: announce, logger: logger}, nil
}

// inTx runs fn in a transaction that holds the owner's lock: the changes of
// one owner are decided one at a time. Rows are locked in the
// order of package replylock. READ COMMITTED on purpose: a snapshot taken
// with the first statement would be older than what the lock waited for.
// fn may run again (retryDeadlock).
func (s *Service) inTx(ctx context.Context, owner int64, fn func(tx pgx.Tx) error) error {
	return s.retryDeadlock(ctx, func(tx pgx.Tx) error {
		if err := replylock.Owner(ctx, tx, owner); err != nil {
			return err
		}
		return fn(tx)
	})
}

// retryDeadlock runs fn in a transaction, again when PostgreSQL ended it to
// resolve a deadlock: a safety net, the lock order is what avoids them. fn
// sets anew, each time, whatever it leaves outside.
func (s *Service) retryDeadlock(ctx context.Context, fn func(tx pgx.Tx) error) error {
	const attempts = 3
	var err error
	for range attempts {
		err = pgx.BeginFunc(ctx, s.pool, fn)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "40P01" {
			return err
		}
		s.logger.Warn("replyassist: transaction retried after a deadlock")
	}
	return err
}

// chatSettingsChanged tells the owner's sessions (as UpdateChatAnalysis,
// the hint's name of old); a failure is only logged (the next read shows
// the change).
func (s *Service) chatSettingsChanged(ctx context.Context, owner, chatID int64) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), announceTimeout)
	defer cancel()
	if err := s.announce.AnnounceChatAnalysis(ctx, owner, chatID); err != nil {
		s.logger.Warn("chat settings not announced", "err", err)
	}
}

func (s *Service) profileChanged(ctx context.Context, owner, profileUserID int64) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), announceTimeout)
	defer cancel()
	if err := s.announce.AnnounceContactProfile(ctx, owner, profileUserID); err != nil {
		s.logger.Warn("contact profile not announced", "err", err)
	}
}
