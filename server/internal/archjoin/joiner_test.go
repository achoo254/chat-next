package archjoin

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"app.local/server/internal/bridge"
	bridgeengine "app.local/server/internal/bridge/engine"
	"app.local/server/internal/kb"
)

// fakeChannels stands in for the bridge: it answers joins with joinRes or
// joinErr and records every join and leave.
type fakeChannels struct {
	mu       sync.Mutex
	joinRes  bridgeengine.ArchivedChannel
	joinErr  error
	leaveErr error
	joins    []string
	leaves   []int64
}

func (f *fakeChannels) JoinArchived(_ context.Context, _ int64, username string) (bridgeengine.ArchivedChannel, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.joins = append(f.joins, username)
	if f.joinErr != nil {
		return bridgeengine.ArchivedChannel{}, f.joinErr
	}
	return f.joinRes, nil
}

func (f *fakeChannels) LeaveArchived(_ context.Context, _, chatID int64) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.leaves = append(f.leaves, chatID)
	return f.leaveErr
}

// fakeRecorder records the results; err answers every record.
type fakeRecorder struct {
	got []kb.ArchChannel
	err error
}

func (r *fakeRecorder) RecordArchChannel(_ context.Context, _, _ int64, c kb.ArchChannel) error {
	r.got = append(r.got, c)
	return r.err
}

func newTestJoiner(ch *fakeChannels, rec *fakeRecorder) *Joiner {
	return New(ch, rec, slog.New(slog.NewTextHandler(io.Discard, nil)))
}

var req = kb.ArchChannelRequest{OwnerID: 1, SourceID: 10, Ref: "fake_arch_one"}

func TestAJoinRecordsTheChatAndWhetherTheFeatureJoinedIt(t *testing.T) {
	ch := &fakeChannels{joinRes: bridgeengine.ArchivedChannel{ChatID: 55, ByFeature: true}}
	rec := &fakeRecorder{}
	newTestJoiner(ch, rec).join(context.Background(), req)
	if len(ch.joins) != 1 || ch.joins[0] != "fake_arch_one" || len(rec.got) != 1 || rec.got[0] != (kb.ArchChannel{ChatID: 55, ByFeature: true}) {
		t.Fatalf("joins %v, recorded %+v", ch.joins, rec.got)
	}
}

func TestAJoinAndALeaveAreQueuedAndCarriedOut(t *testing.T) {
	ch := &fakeChannels{joinRes: bridgeengine.ArchivedChannel{ChatID: 55, ByFeature: true}}
	rec := &fakeRecorder{}
	j := newTestJoiner(ch, rec)
	if err := j.JoinArchChannel(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if err := j.LeaveArchChannel(context.Background(), kb.ArchChannelRequest{OwnerID: 1, SourceID: 11, ChatID: 77}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); j.Run(ctx) }()
	deadline := time.Now().Add(5 * time.Second)
	for {
		ch.mu.Lock()
		n := len(ch.leaves)
		ch.mu.Unlock()
		if n == 1 || time.Now().After(deadline) {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	<-done
	if len(ch.joins) != 1 || len(ch.leaves) != 1 || ch.leaves[0] != 77 || len(rec.got) != 2 || rec.got[1] != (kb.ArchChannel{}) {
		t.Fatalf("joins %v, leaves %v, recorded %+v", ch.joins, ch.leaves, rec.got)
	}
}

func TestAFloodWaitHoldsTheJoinsBackWithoutAskingAgain(t *testing.T) {
	ch := &fakeChannels{joinErr: &bridge.RateLimitError{RetryAfter: 10 * time.Minute}}
	rec := &fakeRecorder{}
	j := newTestJoiner(ch, rec)
	now := time.Date(2026, 12, 6, 9, 0, 0, 0, time.UTC)
	j.now = func() time.Time { return now }
	j.join(context.Background(), req)
	j.join(context.Background(), req)
	if len(ch.joins) != 1 || len(rec.got) != 2 || rec.got[0].Error != kb.ArchJoinFloodWait || rec.got[1].Error != kb.ArchJoinFloodWait {
		t.Fatalf("joins %v, recorded %+v", ch.joins, rec.got)
	}
	now = now.Add(11 * time.Minute)
	ch.joinErr = nil
	ch.joinRes = bridgeengine.ArchivedChannel{ChatID: 9, ByFeature: true}
	j.join(context.Background(), req)
	if len(ch.joins) != 2 || rec.got[2].ChatID != 9 {
		t.Fatalf("after the wait: joins %v, recorded %+v", ch.joins, rec.got)
	}
}

func TestAFailedJoinRecordsItsCode(t *testing.T) {
	for err, want := range map[error]string{
		bridgeengine.ErrNoPublicChannelsAccount: kb.ArchJoinNoTelegram,
		bridge.ErrSessionRevoked:                kb.ArchJoinNoTelegram,
		bridgeengine.ErrSyncOff:                 kb.ArchJoinSyncOff,
		bridge.ErrNoSuchChannel:                 "not_public",
		&bridge.InputError{Message: "bad"}:      "not_public",
		bridge.ErrNotAllowed:                    "not_allowed",
		errors.New("network down"):              "join_failed",
	} {
		rec := &fakeRecorder{}
		newTestJoiner(&fakeChannels{joinErr: err}, rec).join(context.Background(), req)
		if len(rec.got) != 1 || rec.got[0].Error != want || rec.got[0].ChatID != 0 {
			t.Errorf("%v: recorded %+v, want %s", err, rec.got, want)
		}
	}
}

// A source rejected or dropped while its channel was joined: a channel the
// feature joined is left, one the owner was in already never is.
func TestAJoinForASourceNoLongerReadIsUndoneOnlyWhenTheFeatureJoined(t *testing.T) {
	ch := &fakeChannels{joinRes: bridgeengine.ArchivedChannel{ChatID: 55, ByFeature: true}}
	newTestJoiner(ch, &fakeRecorder{err: kb.ErrArchNotReading}).join(context.Background(), req)
	if len(ch.leaves) != 1 || ch.leaves[0] != 55 {
		t.Fatalf("leaves %v", ch.leaves)
	}
	ch = &fakeChannels{joinRes: bridgeengine.ArchivedChannel{ChatID: 55}}
	newTestJoiner(ch, &fakeRecorder{err: kb.ErrArchNotReading}).join(context.Background(), req)
	if len(ch.leaves) != 0 {
		t.Fatalf("left the owner's own channel: %v", ch.leaves)
	}
}

func TestALeaveThatFailedKeepsTheChat(t *testing.T) {
	rec := &fakeRecorder{}
	newTestJoiner(&fakeChannels{leaveErr: errors.New("network down")}, rec).leave(context.Background(), kb.ArchChannelRequest{OwnerID: 1, SourceID: 11, ChatID: 77})
	if len(rec.got) != 0 {
		t.Fatalf("recorded %+v", rec.got)
	}
	rec = &fakeRecorder{}
	newTestJoiner(&fakeChannels{leaveErr: bridgeengine.ErrNotFound}, rec).leave(context.Background(), kb.ArchChannelRequest{OwnerID: 1, SourceID: 11, ChatID: 77})
	if len(rec.got) != 1 || rec.got[0] != (kb.ArchChannel{}) {
		t.Fatalf("a chat no longer synced is recorded left: %+v", rec.got)
	}
}
