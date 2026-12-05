// Package archjoin joins and leaves the Telegram channels of the Architecture
// menu's sources (ADR 0042) on the owner's own Telegram account, through the
// Chat Bridge. It is the knowledge base's kb.ArchJoiner: the knowledge base
// decides (only an approval asks to join; only a channel joined for the
// feature is ever left) and counts the daily cap; this package carries the
// work out off the caller's request, one job at a time, and records each
// result with RecordArchChannel.
package archjoin

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"app.local/server/internal/bridge"
	bridgeengine "app.local/server/internal/bridge/engine"
	"app.local/server/internal/kb"
)

// Channels joins and leaves public channels on an owner's account
// (*bridgeengine.Engine).
type Channels interface {
	JoinArchived(ctx context.Context, owner int64, username string) (bridgeengine.ArchivedChannel, error)
	LeaveArchived(ctx context.Context, owner, chatID int64) error
}

// Recorder records a join's or a leave's result (*kb.Service).
type Recorder interface {
	RecordArchChannel(ctx context.Context, owner, sourceID int64, c kb.ArchChannel) error
}

const (
	// queueSize bounds the jobs waiting; at most kb.ArchJoinsPerDay joins a
	// day per owner come in, so it is only full when something is stuck.
	queueSize = 256
	// callTimeout bounds one join or leave.
	callTimeout = 2 * time.Minute
)

// Error codes a failed join records, besides the kb.ArchJoin* ones that keep
// the source waiting.
const (
	errNotPublic  = "not_public"
	errNotAllowed = "not_allowed"
	errJoinFailed = "join_failed"
)

type job struct {
	leave bool
	req   kb.ArchChannelRequest
}

// Joiner implements kb.ArchJoiner. Run carries the jobs out.
type Joiner struct {
	channels Channels
	recorder Recorder
	logger   *slog.Logger
	jobs     chan job
	now      func() time.Time

	mu sync.Mutex
	// floodUntil is, per owner, until when Telegram asked the account to wait:
	// joins meanwhile are held back without asking it again.
	floodUntil map[int64]time.Time
}

var _ kb.ArchJoiner = (*Joiner)(nil)

// New returns a joiner; Run starts it.
func New(channels Channels, recorder Recorder, logger *slog.Logger) *Joiner {
	return &Joiner{channels: channels, recorder: recorder, logger: logger, jobs: make(chan job, queueSize), now: time.Now,
		floodUntil: map[int64]time.Time{}}
}

// JoinArchChannel implements kb.ArchJoiner: it queues the join and returns.
// A join that does not fit in the queue stays waiting in the knowledge base,
// which asks for it again after kb.ArchJoinRetryAfter.
func (j *Joiner) JoinArchChannel(_ context.Context, req kb.ArchChannelRequest) error {
	j.enqueue(job{req: req})
	return nil
}

// LeaveArchChannel implements kb.ArchJoiner: it queues the leave and returns.
func (j *Joiner) LeaveArchChannel(_ context.Context, req kb.ArchChannelRequest) error {
	j.enqueue(job{leave: true, req: req})
	return nil
}

func (j *Joiner) enqueue(jb job) {
	select {
	case j.jobs <- jb:
	default:
		j.logger.Warn("architecture channel queue full; the job is dropped", "leave", jb.leave, "source", jb.req.SourceID)
	}
}

// Run carries the queued joins and leaves out, one at a time, until ctx ends.
func (j *Joiner) Run(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case jb := <-j.jobs:
			callCtx, cancel := context.WithTimeout(ctx, callTimeout)
			if jb.leave {
				j.leave(callCtx, jb.req)
			} else {
				j.join(callCtx, jb.req)
			}
			cancel()
		}
	}
}

func (j *Joiner) join(ctx context.Context, req kb.ArchChannelRequest) {
	j.mu.Lock()
	until := j.floodUntil[req.OwnerID]
	j.mu.Unlock()
	if j.now().Before(until) {
		j.record(ctx, req, kb.ArchChannel{Error: kb.ArchJoinFloodWait})
		return
	}
	res, err := j.channels.JoinArchived(ctx, req.OwnerID, req.Ref)
	if err != nil {
		var limit *bridge.RateLimitError
		if errors.As(err, &limit) {
			j.mu.Lock()
			j.floodUntil[req.OwnerID] = j.now().Add(limit.RetryAfter)
			j.mu.Unlock()
		}
		code := errorCode(err)
		if code == errJoinFailed && ctx.Err() == nil {
			j.logger.Warn("architecture channel not joined", "source", req.SourceID, "err", err)
		}
		j.record(ctx, req, kb.ArchChannel{Error: code})
		return
	}
	err = j.recorder.RecordArchChannel(ctx, req.OwnerID, req.SourceID, kb.ArchChannel{ChatID: res.ChatID, ByFeature: res.ByFeature})
	switch {
	case errors.Is(err, kb.ErrArchNotReading) || errors.Is(err, kb.ErrNotFound):
		// Rejected, dropped or deleted while it was being joined: leave what
		// was joined for it (never a channel the owner was in already).
		if res.ByFeature {
			if err := j.channels.LeaveArchived(ctx, req.OwnerID, res.ChatID); err != nil && !errors.Is(err, bridgeengine.ErrNotFound) {
				j.logger.Warn("architecture channel joined for a source no longer read was not left", "source", req.SourceID, "err", err)
			}
		}
	case err != nil:
		j.logger.Error("architecture channel joined but not recorded", "source", req.SourceID, "err", err)
	}
}

func (j *Joiner) leave(ctx context.Context, req kb.ArchChannelRequest) {
	err := j.channels.LeaveArchived(ctx, req.OwnerID, req.ChatID)
	if err != nil && !errors.Is(err, bridgeengine.ErrNotFound) {
		// The source keeps its chat; nothing reads a dropped source, and the
		// knowledge base housekeeping asks to leave it again later.
		j.logger.Warn("architecture channel not left", "source", req.SourceID, "err", err)
		return
	}
	j.record(ctx, req, kb.ArchChannel{})
}

func (j *Joiner) record(ctx context.Context, req kb.ArchChannelRequest, c kb.ArchChannel) {
	if err := j.recorder.RecordArchChannel(ctx, req.OwnerID, req.SourceID, c); err != nil && !errors.Is(err, kb.ErrNotFound) {
		j.logger.Error("architecture channel result not recorded", "source", req.SourceID, "err", err)
	}
}

// errorCode is the short code a failed join records.
func errorCode(err error) string {
	var limit *bridge.RateLimitError
	var input *bridge.InputError
	switch {
	case errors.As(err, &limit):
		return kb.ArchJoinFloodWait
	case errors.Is(err, bridgeengine.ErrNoPublicChannelsAccount), errors.Is(err, bridge.ErrSessionRevoked):
		return kb.ArchJoinNoTelegram
	case errors.Is(err, bridgeengine.ErrSyncOff):
		return kb.ArchJoinSyncOff
	case errors.Is(err, bridge.ErrNoSuchChannel), errors.As(err, &input):
		return errNotPublic
	case errors.Is(err, bridge.ErrNotAllowed):
		return errNotAllowed
	}
	return errJoinFailed
}
