package kb

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// The decisions on the architecture sources (ADR 0042). The reader
// machine's Advisor decides on candidates and on sources at the end of their
// trial (DecideArchSource); the owner may decide on any source at any time
// (OverrideArchSource, AddArchSource), and once the owner decided, the
// Advisor's decisions on that source are ignored.
//
// Approving a Telegram channel asks to join it: the request is counted in
// kb.arch_joins (at most ArchJoinsPerDay per owner and day; past that the
// channel waits, join_requested_at empty) and handed to the ArchJoiner after
// the commit. Dropping or rejecting a channel joined for this feature hands
// a leave to it.

// The decisions.
const (
	ArchApprove = "approve"
	ArchReject  = "reject"
	ArchLater   = "later"
	ArchKeep    = "keep"
	ArchDrop    = "drop"
)

// Why a decision changed nothing.
const (
	// ArchIgnoredOwner: the owner decided on the source; the Advisor does not
	// reverse it.
	ArchIgnoredOwner = "owner_decided"
	// ArchIgnoredState: the decision does not fit the source's state now.
	ArchIgnoredState = "state"
)

// ArchChannelRequest is a channel to join or leave for an owner.
type ArchChannelRequest struct {
	OwnerID  int64
	SourceID int64
	// Ref is the channel's public name, without @.
	Ref string
	// ChatID is the chat in Chat, 0 while the channel was not joined.
	ChatID int64
}

// ArchJoiner joins and leaves the Telegram channels of the architecture
// sources on the owner's own Telegram account. It is called after the
// decision is committed and must not block: it queues the work and reports
// the result with RecordArchChannel.
type ArchJoiner interface {
	JoinArchChannel(ctx context.Context, req ArchChannelRequest) error
	LeaveArchChannel(ctx context.Context, req ArchChannelRequest) error
}

// SetArchJoiner sets who joins and leaves the channels; until then (or with
// nil) channels wait to be joined and nothing is left. Call it before the
// service serves.
func (s *Service) SetArchJoiner(j ArchJoiner) { s.archJoiner = j }

// ArchDecision is the Advisor's (or the owner's) decision on a source.
type ArchDecision struct {
	ID       int64  `json:"id"`
	Decision string `json:"decision"`
	// P is the Advisor's confidence, 0 to 100; nil for the owner.
	P      *int   `json:"p"`
	Reason string `json:"reason"`
}

// ArchDecided says what a decision did.
type ArchDecided struct {
	ID      int64 `json:"id"`
	Applied bool  `json:"applied"`
	// Ignored is ArchIgnoredOwner or ArchIgnoredState when not applied.
	Ignored string `json:"ignored,omitempty"`
	// State is the source's state after the call.
	State string `json:"state"`
	// join and leave are the channels to join and leave after the commit
	// (not part of the stored answer, so a retry asks nothing again).
	join, leave []ArchChannelRequest
}

func (d *ArchDecision) check() error {
	switch d.Decision {
	case ArchApprove, ArchReject, ArchLater, ArchKeep, ArchDrop:
	default:
		return invalid("decision must be approve, reject, later, keep or drop")
	}
	if d.ID <= 0 {
		return invalid("id must be a positive integer")
	}
	if d.P == nil || *d.P < 0 || *d.P > 100 {
		return invalid("p must be 0 to 100")
	}
	var err error
	d.Reason, err = cleanArchLine("reason", d.Reason, archReasonMaxRunes)
	return err
}

// archDecisionRow is the part of a source a decision reads and writes.
type archDecisionRow struct {
	kind, ref, state, readState string
	decidedBy                   *string
	chatID                      *int64
	joinedByFeature             bool
	trialSince, joinRequested   *time.Time
	nextAsk                     *time.Time
	seen, kept                  int
	askCount                    int16
	errCode                     *string
}

// decideArch applies decision d by who (ArchByAdvisor or ArchByOwner) to
// source d.ID of owner, inside the caller's transaction under lockArch.
func (s *Service) decideArch(ctx context.Context, tx pgx.Tx, owner, id int64, d ArchDecision, who string) (ArchDecided, error) {
	var r archDecisionRow
	err := tx.QueryRow(ctx, `SELECT kind, ref, state, read_state, decided_by, chat_id, joined_by_feature, trial_since, join_requested_at,
			next_ask_at, seen, kept, ask_count, error
		FROM kb.arch_sources WHERE owner_id = $1 AND id = $2 FOR UPDATE`, owner, id).Scan(
		&r.kind, &r.ref, &r.state, &r.readState, &r.decidedBy, &r.chatID, &r.joinedByFeature, &r.trialSince, &r.joinRequested,
		&r.nextAsk, &r.seen, &r.kept, &r.askCount, &r.errCode)
	if errors.Is(err, pgx.ErrNoRows) {
		return ArchDecided{}, ErrNotFound
	}
	if err != nil {
		return ArchDecided{}, fmt.Errorf("kb: architecture source: %w", err)
	}
	out := ArchDecided{ID: id, State: r.state}
	if who == ArchByAdvisor && r.decidedBy != nil && *r.decidedBy == ArchByOwner {
		out.Ignored = ArchIgnoredOwner
		return out, nil
	}
	next, ok := archNextState(r.state, d.Decision, who)
	if !ok {
		out.Ignored = ArchIgnoredState
		return out, nil
	}
	now := s.now()
	reading := func(st string) bool { return st == ArchTrial || st == ArchActive }
	if d.Decision == ArchLater {
		r.askCount++
		later := now.Add(ArchAskAgainAfter)
		r.nextAsk = &later
	} else {
		r.nextAsk = nil
	}
	if next == ArchTrial && r.state != ArchTrial {
		// A new trial counts afresh.
		r.trialSince, r.seen, r.kept = &now, 0, 0
		r.joinRequested = nil
	}
	if who == ArchByOwner && d.Decision == ArchApprove && reading(r.state) && r.chatID == nil && r.readState == ArchReadError {
		// The owner approving a source whose join failed asks to join it again.
		r.joinRequested = nil
	}
	if reading(next) && r.kind == ArchKindTelegram && r.chatID == nil && r.joinRequested == nil {
		r.readState, r.errCode = ArchReadWaitingJoin, nil
		took, err := takeArchJoin(ctx, tx, owner, now)
		if err != nil {
			return ArchDecided{}, err
		}
		if took {
			r.joinRequested = &now
			out.join = append(out.join, ArchChannelRequest{OwnerID: owner, SourceID: id, Ref: r.ref})
		}
	}
	var leaveAsked *time.Time
	if reading(r.state) && !reading(next) && r.joinedByFeature && r.chatID != nil {
		out.leave = append(out.leave, ArchChannelRequest{OwnerID: owner, SourceID: id, Ref: r.ref, ChatID: *r.chatID})
		leaveAsked = &now
	}
	var p *int16
	if d.P != nil {
		v := int16(*d.P)
		p = &v
	}
	if _, err := tx.Exec(ctx, `UPDATE kb.arch_sources SET state = $3, trial_since = $4, seen = $5, kept = $6, decided_by = $7,
			decision_p = $8, decision_reason = $9, decided_at = $10, ask_count = $11, next_ask_at = $12, read_state = $13, error = $14,
			join_requested_at = $15, leave_requested_at = coalesce($16, leave_requested_at)
		WHERE owner_id = $1 AND id = $2`, owner, id, next, r.trialSince, r.seen, r.kept, who,
		p, d.Reason, now, r.askCount, r.nextAsk, r.readState, r.errCode, r.joinRequested, leaveAsked); err != nil {
		return ArchDecided{}, fmt.Errorf("kb: decide architecture source: %w", err)
	}
	out.Applied, out.State = true, next
	return out, nil
}

// archNextState is the state a decision leads from state to; ok is false
// when it does not fit. The Advisor approves, rejects or puts off a
// candidate, keeps a source on trial, and drops one it reads; the owner
// approves (on trial, an active one stays active), rejects or drops any.
func archNextState(state, decision, who string) (string, bool) {
	if who == ArchByOwner {
		switch decision {
		case ArchApprove:
			if state == ArchActive {
				return ArchActive, true
			}
			return ArchTrial, true
		case ArchReject:
			return ArchRejected, true
		case ArchDrop:
			return ArchDropped, true
		}
		return "", false
	}
	switch {
	case decision == ArchApprove && state == ArchCandidate:
		return ArchTrial, true
	case decision == ArchReject && state == ArchCandidate:
		return ArchRejected, true
	case decision == ArchLater && state == ArchCandidate:
		return ArchCandidate, true
	case decision == ArchKeep && state == ArchTrial:
		return ArchActive, true
	case decision == ArchDrop && (state == ArchTrial || state == ArchActive):
		return ArchDropped, true
	}
	return "", false
}

// takeArchJoin counts one channel join of owner today (Vietnam time); false
// when ArchJoinsPerDay were counted already. Days past a week go.
func takeArchJoin(ctx context.Context, tx pgx.Tx, owner int64, now time.Time) (bool, error) {
	day := archDayStart(now)
	if _, err := tx.Exec(ctx, `DELETE FROM kb.arch_joins WHERE owner_id = $1 AND joined_on < $2::date - 7`, owner, day); err != nil {
		return false, fmt.Errorf("kb: architecture joins: %w", err)
	}
	var n int16
	err := tx.QueryRow(ctx, `INSERT INTO kb.arch_joins AS j (owner_id, joined_on, count) VALUES ($1, $2::date, 1)
		ON CONFLICT (owner_id, joined_on) DO UPDATE SET count = j.count + 1 WHERE j.count < $3
		RETURNING count`, owner, day, ArchJoinsPerDay).Scan(&n)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("kb: architecture joins: %w", err)
	}
	return true, nil
}

// archJoinNeverReachedTelegram: the joiner stopped before calling Telegram
// (no signed-in account, or its sync off).
func archJoinNeverReachedTelegram(code string) bool {
	return code == ArchJoinNoTelegram || code == ArchJoinSyncOff
}

// giveBackArchJoin returns one place of owner's join cap for the day of
// taken, when the place was taken.
func giveBackArchJoin(ctx context.Context, tx pgx.Tx, owner int64, taken time.Time) error {
	if _, err := tx.Exec(ctx, `UPDATE kb.arch_joins SET count = count - 1 WHERE owner_id = $1 AND joined_on = $2::date AND count > 0`,
		owner, archDayStart(taken)); err != nil {
		return fmt.Errorf("kb: architecture joins: %w", err)
	}
	return nil
}

// runArchChannels hands the joins and leaves of a committed decision to
// the joiner. A join the joiner refuses marks the source join_failed.
func (s *Service) runArchChannels(ctx context.Context, d ArchDecided) {
	if s.archJoiner == nil {
		return
	}
	for _, req := range d.join {
		if err := s.archJoiner.JoinArchChannel(ctx, req); err != nil {
			// Best effort: the source then shows the error until decided again.
			_ = s.RecordArchChannel(ctx, req.OwnerID, req.SourceID, ArchChannel{Error: "join_failed"})
		}
	}
	for _, req := range d.leave {
		// Best effort: a channel not left stays joined, nothing is read of it.
		_ = s.archJoiner.LeaveArchChannel(ctx, req)
	}
}

// ArchChannel is the joiner's result for one source.
type ArchChannel struct {
	// ChatID is the joined chat in Chat; 0 records that the channel was left.
	ChatID int64
	// ByFeature: the channel was joined for this feature (the account was
	// not in it before), so dropping the source leaves it.
	ByFeature bool
	// Error is a short code when the join failed; ChatID is then ignored.
	Error string
}

// RecordArchChannel records the joiner's result for source sourceID of
// owner: joined (the source reads from the chat), left, or failed. A failure
// that only holds the join back (ArchJoinFloodWait, ArchJoinNoTelegram,
// ArchJoinSyncOff) keeps the source waiting to be joined, and it is asked
// again later. A join of a source no longer on trial or active is
// ErrArchNotReading, and the joiner leaves the channel if it joined it. A
// source of someone else is ErrNotFound.
func (s *Service) RecordArchChannel(ctx context.Context, owner, sourceID int64, c ArchChannel) error {
	if c.Error != "" && !intelErrorPattern.MatchString(c.Error) {
		return invalid("error must be a short code of lower-case letters and _")
	}
	if c.ChatID < 0 {
		return invalid("chat id must not be negative")
	}
	return s.write(ctx, OpContent, func(tx pgx.Tx) error {
		if err := lockArch(ctx, tx, owner); err != nil {
			return err
		}
		var tag pgconn.CommandTag
		var err error
		switch {
		case c.Error != "":
			return s.recordArchJoinError(ctx, tx, owner, sourceID, c.Error)
		case c.ChatID > 0:
			// A second join of a channel recorded already finds the account in
			// it: it was still joined for this feature if the first one was.
			tag, err = tx.Exec(ctx, `UPDATE kb.arch_sources SET chat_id = $3,
					joined_by_feature = CASE WHEN chat_id IS NOT NULL THEN joined_by_feature OR $4 ELSE $4 END, error = NULL,
					read_state = CASE WHEN read_state IN ('waiting_join', 'error') THEN 'ok' ELSE read_state END
				WHERE owner_id = $1 AND id = $2 AND state IN ('trial', 'active')`, owner, sourceID, c.ChatID, c.ByFeature)
			if err == nil && tag.RowsAffected() == 0 && c.ByFeature {
				// Rejected or dropped while it was being joined for this feature:
				// keep the channel noted so the housekeeping round leaves it, and
				// asks again until it is left (retryArchLeaves).
				tag, err = tx.Exec(ctx, `UPDATE kb.arch_sources SET chat_id = $3, joined_by_feature = true, leave_requested_at = NULL
					WHERE owner_id = $1 AND id = $2 AND state IN ('rejected', 'dropped')`, owner, sourceID, c.ChatID)
			}
			if err == nil && tag.RowsAffected() == 0 {
				// Rejected or dropped while it was being joined: nothing reads it.
				var exists bool
				if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.arch_sources WHERE owner_id = $1 AND id = $2)`, owner, sourceID).Scan(&exists); err != nil {
					return fmt.Errorf("kb: architecture channel: %w", err)
				}
				if exists {
					return ErrArchNotReading
				}
			}
		default:
			tag, err = tx.Exec(ctx, `UPDATE kb.arch_sources SET chat_id = NULL, joined_by_feature = false, join_requested_at = NULL,
					leave_requested_at = NULL
				WHERE owner_id = $1 AND id = $2`, owner, sourceID)
		}
		if err != nil {
			return fmt.Errorf("kb: architecture channel: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return nil
	})
}

// recordArchJoinError records a failed join of source sourceID of owner. A
// join held back for a while keeps waiting and is asked again
// (retryArchJoins); one that never reached Telegram gives its place of the
// cap back, on the day it was asked.
func (s *Service) recordArchJoinError(ctx context.Context, tx pgx.Tx, owner, sourceID int64, code string) error {
	var asked *time.Time
	err := tx.QueryRow(ctx, `UPDATE kb.arch_sources SET read_state = CASE WHEN $4 THEN 'waiting_join' ELSE 'error' END, error = $3
		WHERE owner_id = $1 AND id = $2 RETURNING join_requested_at`, owner, sourceID, code, archJoinRetried(code)).Scan(&asked)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return fmt.Errorf("kb: architecture channel: %w", err)
	}
	if !archJoinNeverReachedTelegram(code) {
		return nil
	}
	taken := s.now()
	if asked != nil {
		taken = *asked
	}
	return giveBackArchJoin(ctx, tx, owner, taken)
}
