package kb

import (
	"context"
	"testing"
	"time"
)

// Only an approval asks to join; a channel the owner was in already is never
// left when its source is dropped.
func TestArchJoinOnlyOnApprovalAndLeaveOnlyWhatTheFeatureJoined(t *testing.T) {
	ctx := context.Background()
	f, pc, j := archOpen(t)
	f.archCandidates(pc, "fake_rejected", "fake_later", "fake_owners")
	f.archDecide(pc, f.archSource(f.owner, "fake_rejected").ID, ArchReject)
	f.archDecide(pc, f.archSource(f.owner, "fake_later").ID, ArchLater)
	if joins, _ := j.counts(); joins != 0 {
		t.Fatalf("reject or later asked to join: %+v", j.joins)
	}
	owners := f.archSource(f.owner, "fake_owners")
	f.archDecide(pc, owners.ID, ArchApprove)
	if err := f.svc.RecordArchChannel(ctx, f.owner, owners.ID, ArchChannel{ChatID: 7001, ByFeature: false}); err != nil {
		t.Fatal(err)
	}
	f.archDecide(pc, owners.ID, ArchDrop)
	if _, leaves := j.counts(); leaves != 0 {
		t.Fatalf("left the owner's own channel: %+v", j.leaves)
	}
	// A channel joined after its source was dropped is not recorded: the joiner leaves it.
	if err := f.svc.RecordArchChannel(ctx, f.owner, owners.ID, ArchChannel{ChatID: 7002, ByFeature: true}); err != ErrArchNotReading {
		t.Fatalf("join of a dropped source: %v", err)
	}
	if s := f.archSource(f.owner, "fake_owners"); s.ChatID == nil || *s.ChatID != 7001 {
		t.Fatalf("dropped source changed %+v", s)
	}
}

// A join held back (the day's cap, or Telegram asking to wait) is asked again
// by the housekeeping round, within the daily cap, with no new approval.
func TestArchJoinsWaitingAreAskedAgain(t *testing.T) {
	ctx := context.Background()
	f, pc, j := archOpen(t)
	refs := []string{"fake_join_1", "fake_join_2", "fake_join_3", "fake_join_4", "fake_join_5", "fake_join_6", "fake_join_7"}
	f.archCandidates(pc, refs...)
	for _, r := range refs {
		f.archDecide(pc, f.archSource(f.owner, r).ID, ArchApprove)
	}
	if joins, _ := j.counts(); joins != ArchJoinsPerDay {
		t.Fatalf("joins %d", joins)
	}
	// Same day: the cap holds.
	if n, err := f.svc.retryArchJoins(ctx); err != nil || n != 0 {
		t.Fatalf("retried %d %v the same day", n, err)
	}

	// The first one met a flood wait: it keeps waiting, with the reason.
	first := f.archSource(f.owner, "fake_join_1")
	if err := f.svc.RecordArchChannel(ctx, f.owner, first.ID, ArchChannel{Error: ArchJoinFloodWait}); err != nil {
		t.Fatal(err)
	}
	first = f.archSource(f.owner, "fake_join_1")
	if first.ReadState != ArchReadWaitingJoin || first.Error != ArchJoinFloodWait {
		t.Fatalf("flood wait %+v", first)
	}
	// Any other failure ends the wait.
	second := f.archSource(f.owner, "fake_join_2")
	if err := f.svc.RecordArchChannel(ctx, f.owner, second.ID, ArchChannel{Error: "not_public"}); err != nil {
		t.Fatal(err)
	}
	if s := f.archSource(f.owner, "fake_join_2"); s.ReadState != ArchReadError {
		t.Fatalf("not public %+v", s)
	}
	// The others joined.
	for _, r := range refs[2:5] {
		if err := f.svc.RecordArchChannel(ctx, f.owner, f.archSource(f.owner, r).ID, ArchChannel{ChatID: 8000, ByFeature: true}); err != nil {
			t.Fatal(err)
		}
	}

	// Next day: the two capped ones first, then the flood-waited one; at most five.
	f.clock = f.clock.Add(24 * time.Hour)
	n, err := f.svc.retryArchJoins(ctx)
	if err != nil || n != 3 {
		t.Fatalf("retried %d %v", n, err)
	}
	joins, _ := j.counts()
	got := []string{}
	for _, r := range j.joins[ArchJoinsPerDay:joins] {
		got = append(got, r.Ref)
	}
	if len(got) != 3 || got[0] != "fake_join_6" || got[1] != "fake_join_7" || got[2] != "fake_join_1" {
		t.Fatalf("asked again %v", got)
	}
	// Handed now: not asked again before ArchJoinRetryAfter.
	if n, err := f.svc.retryArchJoins(ctx); err != nil || n != 0 {
		t.Fatalf("asked twice %d %v", n, err)
	}
	f.clock = f.clock.Add(ArchJoinRetryAfter + time.Minute)
	if n, err := f.svc.retryArchJoins(ctx); err != nil || n != 2 {
		t.Fatalf("after the wait %d %v", n, err)
	}
	if c := f.count(`SELECT count FROM kb.arch_joins WHERE owner_id = $1 AND joined_on = $2::date`, f.owner, archDayStart(f.clock)); c != ArchJoinsPerDay {
		t.Fatalf("counted %d", c)
	}
	// The cap holds the rest back.
	f.clock = f.clock.Add(ArchJoinRetryAfter + time.Minute)
	if n, err := f.svc.retryArchJoins(ctx); err != nil || n != 0 {
		t.Fatalf("past the cap %d %v", n, err)
	}
}

func TestArchJoinWithoutTelegramGivesItsPlaceBack(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	f.archCandidates(pc, "fake_no_tg")
	src := f.archSource(f.owner, "fake_no_tg")
	f.archDecide(pc, src.ID, ArchApprove)
	day := archDayStart(f.clock)
	countToday := func() int {
		return f.count(`SELECT count FROM kb.arch_joins WHERE owner_id = $1 AND joined_on = $2::date`, f.owner, day)
	}
	if c := countToday(); c != 1 {
		t.Fatalf("counted %d", c)
	}
	// Telegram was never asked: the place comes back, the source keeps waiting.
	if err := f.svc.RecordArchChannel(ctx, f.owner, src.ID, ArchChannel{Error: ArchJoinNoTelegram}); err != nil {
		t.Fatal(err)
	}
	if c := countToday(); c != 0 {
		t.Fatalf("no telegram still counted %d", c)
	}
	if s := f.archSource(f.owner, "fake_no_tg"); s.ReadState != ArchReadWaitingJoin {
		t.Fatalf("not waiting %+v", s)
	}
	// A flood wait reached Telegram: its place stays used.
	f.clock = f.clock.Add(ArchJoinRetryAfter + time.Minute)
	if n, err := f.svc.retryArchJoins(ctx); err != nil || n != 1 {
		t.Fatalf("retried %d %v", n, err)
	}
	if err := f.svc.RecordArchChannel(ctx, f.owner, src.ID, ArchChannel{Error: ArchJoinFloodWait}); err != nil {
		t.Fatal(err)
	}
	if c := countToday(); c != 1 {
		t.Fatalf("flood wait counted %d", c)
	}
}

func TestArchJoinsNotAskedWithoutAJoiner(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	f.svc.SetArchJoiner(nil)
	f.archCandidates(pc, "fake_alone")
	f.archDecide(pc, f.archSource(f.owner, "fake_alone").ID, ArchApprove)
	f.clock = f.clock.Add(24 * time.Hour)
	if n, err := f.svc.retryArchJoins(ctx); err != nil || n != 0 {
		t.Fatalf("retried %d %v", n, err)
	}
}

func TestCheckArchReader(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	if err := f.svc.CheckArchReader(ctx, Viewer{f.owner}, pc); err != nil {
		t.Fatal(err)
	}
	mac := f.machine(f.owner, "mac", 2)
	isErr(t, f.svc.CheckArchReader(ctx, Viewer{f.owner}, mac), ErrArchNotReader, "another machine")
	isErr(t, f.svc.CheckArchReader(ctx, Viewer{f.other}, pc), ErrArchNotReader, "another account")
	isErr(t, f.svc.CheckArchReader(ctx, Viewer{f.owner}, 0), ErrInvalid, "no machine")
}
