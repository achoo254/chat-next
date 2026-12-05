package kb

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
)

// Asking again for the Telegram channels that wait to be joined (ADR 0042).
// An approved channel past the day's ArchJoinsPerDay, or one whose join was
// held back (Telegram asked to wait, no Telegram account signed in, its sync
// off), stays waiting_join; the housekeeping round hands it to the joiner
// again, within the same daily cap, without anyone approving it again.

// The joiner's error codes that only hold a join back: the source keeps
// waiting and is asked again.
const (
	// ArchJoinFloodWait: Telegram asked the account to wait.
	ArchJoinFloodWait = "flood_wait"
	// ArchJoinNoTelegram: the owner has no signed-in Telegram account.
	ArchJoinNoTelegram = "no_telegram"
	// ArchJoinSyncOff: the owner's Telegram account does not sync its chats.
	ArchJoinSyncOff = "telegram_sync_off"
)

// ArchLeaveRetryAfter is how long a leave handed to the joiner waits before
// it is asked again: the leave failed, or was lost in a restart.
const ArchLeaveRetryAfter = time.Hour

// archLeavesPerRound bounds the leaves one housekeeping round hands over.
const archLeavesPerRound = 5

// ArchJoinRetryAfter is how long a join handed to the joiner waits for its
// result before it is asked again (a held-back join, or one lost in a restart).
const ArchJoinRetryAfter = time.Hour

// ErrArchNotReading is RecordArchChannel's answer for a join of a source that
// is no longer on trial or active.
var ErrArchNotReading = errors.New("kb: the architecture source is no longer read")

func archJoinRetried(code string) bool {
	switch code {
	case ArchJoinFloodWait, ArchJoinNoTelegram, ArchJoinSyncOff:
		return true
	}
	return false
}

// archJoinDue is the condition, on kb.arch_sources src, of a Telegram
// channel to ask to join again at $2 (the time before which a request is old).
const archJoinDue = `src.kind = 'telegram' AND src.state IN ('trial', 'active') AND src.chat_id IS NULL
	AND src.read_state = 'waiting_join' AND (src.join_requested_at IS NULL OR src.join_requested_at < $2)`

// retryArchJoins hands the joiner the channels due to be joined again, for
// every owner, at most ArchJoinsPerDay a day each (the decisions' joins
// count too). It returns how many it handed; nothing without a joiner.
func (s *Service) retryArchJoins(ctx context.Context) (int, error) {
	if s.archJoiner == nil {
		return 0, nil
	}
	now := s.now()
	// $1 only keeps archJoinDue's $2 where it expects it.
	rows, err := s.pool.Query(ctx, `SELECT DISTINCT src.owner_id FROM kb.arch_sources src WHERE src.owner_id > $1 AND `+archJoinDue,
		int64(0), now.Add(-ArchJoinRetryAfter))
	if err != nil {
		return 0, fmt.Errorf("kb: architecture joins due: %w", err)
	}
	owners, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return 0, fmt.Errorf("kb: architecture joins due: %w", err)
	}
	handed := 0
	for _, owner := range owners {
		var d ArchDecided
		err := s.write(ctx, OpContent, func(tx pgx.Tx) error {
			d = ArchDecided{}
			if err := lockArch(ctx, tx, owner); err != nil {
				return err
			}
			rows, err := tx.Query(ctx, `SELECT src.id, src.ref FROM kb.arch_sources src WHERE src.owner_id = $1 AND `+archJoinDue+`
				ORDER BY src.join_requested_at NULLS FIRST, src.id FOR UPDATE`, owner, now.Add(-ArchJoinRetryAfter))
			if err != nil {
				return fmt.Errorf("kb: architecture joins due: %w", err)
			}
			due, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (ArchChannelRequest, error) {
				req := ArchChannelRequest{OwnerID: owner}
				return req, r.Scan(&req.SourceID, &req.Ref)
			})
			if err != nil {
				return fmt.Errorf("kb: architecture joins due: %w", err)
			}
			for _, req := range due {
				took, err := takeArchJoin(ctx, tx, owner, now)
				if err != nil {
					return err
				}
				if !took {
					break
				}
				if _, err := tx.Exec(ctx, `UPDATE kb.arch_sources SET join_requested_at = $3 WHERE owner_id = $1 AND id = $2`,
					owner, req.SourceID, now); err != nil {
					return fmt.Errorf("kb: architecture join: %w", err)
				}
				d.join = append(d.join, req)
			}
			return nil
		})
		if err != nil {
			return handed, err
		}
		s.runArchChannels(ctx, d)
		handed += len(d.join)
	}
	return handed, nil
}

// archLeaveDue is the condition, on kb.arch_sources src, of a channel joined
// for this feature whose source was rejected or dropped, to ask to leave
// again at $2 (the time before which a request is old).
const archLeaveDue = `src.state IN ('rejected', 'dropped') AND src.joined_by_feature AND src.chat_id IS NOT NULL
	AND (src.leave_requested_at IS NULL OR src.leave_requested_at < $2)`

// retryArchLeaves hands the joiner the channels still joined for rejected
// or dropped sources (a leave that failed, or was lost in a restart), at
// most archLeavesPerRound, each at most once every ArchLeaveRetryAfter. A
// leave that succeeds clears the source's chat (RecordArchChannel). It
// returns how many it handed; nothing without a joiner.
func (s *Service) retryArchLeaves(ctx context.Context) (int, error) {
	if s.archJoiner == nil {
		return 0, nil
	}
	now := s.now()
	type due struct{ owner, id int64 }
	// $1 only keeps archLeaveDue's $2 where it expects it.
	rows, err := s.pool.Query(ctx, `SELECT src.owner_id, src.id FROM kb.arch_sources src WHERE src.owner_id > $1 AND `+archLeaveDue+`
		ORDER BY src.leave_requested_at NULLS FIRST, src.id LIMIT $3`, int64(0), now.Add(-ArchLeaveRetryAfter), archLeavesPerRound)
	if err != nil {
		return 0, fmt.Errorf("kb: architecture leaves due: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (due, error) {
		var d due
		return d, r.Scan(&d.owner, &d.id)
	})
	if err != nil {
		return 0, fmt.Errorf("kb: architecture leaves due: %w", err)
	}
	handed := 0
	for _, d := range list {
		var leave []ArchChannelRequest
		err := s.write(ctx, OpContent, func(tx pgx.Tx) error {
			leave = nil
			if err := lockArch(ctx, tx, d.owner); err != nil {
				return err
			}
			// Checked again under the lock: the owner may have approved it meanwhile.
			req := ArchChannelRequest{OwnerID: d.owner, SourceID: d.id}
			err := tx.QueryRow(ctx, `UPDATE kb.arch_sources src SET leave_requested_at = $4
				WHERE src.owner_id = $1 AND `+archLeaveDue+` AND src.id = $3 RETURNING src.ref, src.chat_id`,
				d.owner, now.Add(-ArchLeaveRetryAfter), d.id, now).Scan(&req.Ref, &req.ChatID)
			if errors.Is(err, pgx.ErrNoRows) {
				return nil
			}
			if err != nil {
				return fmt.Errorf("kb: architecture leave: %w", err)
			}
			leave = append(leave, req)
			return nil
		})
		if err != nil {
			return handed, err
		}
		s.runArchChannels(ctx, ArchDecided{leave: leave})
		handed += len(leave)
	}
	return handed, nil
}

// retryArchJoinsRound is retryArchJoins and retryArchLeaves in the
// housekeeping round.
func (s *Service) retryArchJoinsRound(ctx context.Context, logger *slog.Logger) {
	n, err := s.retryArchJoins(ctx)
	archRoundLog(ctx, logger, "joins", "join", n, err)
	n, err = s.retryArchLeaves(ctx)
	archRoundLog(ctx, logger, "leaves", "leave", n, err)
}

func archRoundLog(ctx context.Context, logger *slog.Logger, what, verb string, n int, err error) {
	switch {
	case errors.Is(err, ErrClosed):
		logger.Debug("knowledge base architecture "+what+" skipped: closed", "err", err)
	case err != nil:
		if ctx.Err() == nil {
			logger.Error("knowledge base architecture "+what+" failed", "err", err)
		}
	case n > 0:
		logger.Info("knowledge base architecture channels asked to "+verb+" again", "channels", n)
	}
}

// CheckArchReader is nil when machineID is v's chosen architecture reader and
// still a machine of v, ErrArchNotReader otherwise. It writes nothing.
func (s *Service) CheckArchReader(ctx context.Context, v Viewer, machineID int64) error {
	if v.guest() {
		return ErrForbidden
	}
	if machineID <= 0 {
		return invalid("machine id must be a positive integer")
	}
	var reader bool
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.arch_settings r WHERE `+archReaderCondition+`)`,
			sc.viewer, machineID, s.tenantID).Scan(&reader); err != nil {
			return fmt.Errorf("kb: architecture reader: %w", err)
		}
		return nil
	})
	if err != nil {
		return err
	}
	if !reader {
		return ErrArchNotReader
	}
	return nil
}
