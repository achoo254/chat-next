// Package replyassist keeps the reply assistant and the contact profiles of
// a user (ReplyAssistantService, and the machine calls BeginChatAnalysis,
// PutChatAnalysis and PutContactSuggestions): one place for every rule.
//
//   - A chat is analysed only for its owner's own machine, when the owner is
//     an active member, the chat is synced with Telegram by the owner's own
//     bridge account, and the owner did not hide it from AI (eligibleChat).
//   - A run is counted when it starts, against the owner's daily caps
//     (Asia/Saigon days; 60 runs, 15 of them on the strong model, by
//     default, changed in the settings).
//   - A result is stored unless a stored one read further, or read as far
//     and was stored after its run began (through_seq never moves back, and
//     a run asked again replaces the stored one); the 5 newest per chat are
//     kept.
//   - AI fields and open items are written only for people the owner keeps
//     a profile of, on Telegram, who are members of the analysed chat. A run
//     reads none that come from a chat the owner hides from AI.
//
// The server never runs an AI and keeps no key: machines read the chat with
// their own sign-in and send the result. Data lifecycle (hiding a chat from
// AI, leaving or clearing it, erasing an account) is enforced by database
// triggers, so every path that changes a membership honours it.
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

// Defaults and bounds of the daily caps.
const (
	DefaultDailyCap = 60
	DefaultOpusCap  = 15
	MaxDailyCap     = 500
)

// nameMarksEnabled gives name marks (package namemarks) to the runs of
// machines that know them. Off, marks already stored are still shown, and a
// run that was given them still stores its own.
const nameMarksEnabled = false

// announceTimeout bounds telling the owner's sessions about a change.
const announceTimeout = 5 * time.Second

// saigon is the time zone of the caps' days (Asia/Saigon, no DST).
var saigon = time.FixedZone("ICT", 7*60*60)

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

// Service holds the reply assistant's data.
type Service struct {
	pool     *pgxpool.Pool
	tenantID string
	announce Announcer
	logger   *slog.Logger
	now      func() time.Time
	// nameMarks is nameMarksEnabled, for tests to change.
	nameMarks bool
}

// New returns the service of tenantID.
func New(pool *pgxpool.Pool, tenantID string, announce Announcer, logger *slog.Logger) (*Service, error) {
	if pool == nil || announce == nil || logger == nil || tenantID == "" {
		return nil, errors.New("replyassist: missing dependency")
	}
	return &Service{pool: pool, tenantID: tenantID, announce: announce, logger: logger, now: time.Now, nameMarks: nameMarksEnabled}, nil
}

// today is the Asia/Saigon date of now, as a date column holds it.
func (s *Service) today() time.Time {
	y, m, d := s.now().In(saigon).Date()
	return time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
}

// inTx runs fn in a transaction that holds the owner's lock: runs, caps and
// results of one owner are decided one at a time. Rows are locked in the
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

// analysisChanged tells the owner's sessions; a failure is only logged (the
// next read shows the change).
func (s *Service) analysisChanged(ctx context.Context, owner, chatID int64) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), announceTimeout)
	defer cancel()
	if err := s.announce.AnnounceChatAnalysis(ctx, owner, chatID); err != nil {
		s.logger.Warn("chat analysis not announced", "err", err)
	}
}

func (s *Service) profileChanged(ctx context.Context, owner, profileUserID int64) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), announceTimeout)
	defer cancel()
	if err := s.announce.AnnounceContactProfile(ctx, owner, profileUserID); err != nil {
		s.logger.Warn("contact profile not announced", "err", err)
	}
}
