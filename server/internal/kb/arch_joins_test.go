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
	// The owner's own channel showing up late for a dropped source changes nothing.
	if err := f.svc.RecordArchChannel(ctx, f.owner, owners.ID, ArchChannel{ChatID: 7002, ByFeature: false}); err != ErrArchNotReading {
		t.Fatalf("join of a dropped source: %v", err)
	}
	if s := f.archSource(f.owner, "fake_owners"); s.ChatID == nil || *s.ChatID != 7001 {
		t.Fatalf("dropped source changed %+v", s)
	}
	// A channel this feature joined after its source was dropped is noted,
	// so the housekeeping round leaves it even when the joiner's own leave failed.
	if err := f.svc.RecordArchChannel(ctx, f.owner, owners.ID, ArchChannel{ChatID: 7003, ByFeature: true}); err != nil {
		t.Fatalf("late join for the feature: %v", err)
	}
	if s := f.archSource(f.owner, "fake_owners"); s.ChatID == nil || *s.ChatID != 7003 {
		t.Fatalf("late join not noted %+v", s)
	}
	if n, err := f.svc.retryArchLeaves(ctx); err != nil || n != 1 {
		t.Fatalf("late join not left: %d %v", n, err)
	}
	if _, leaves := j.counts(); leaves != 1 {
		t.Fatalf("leaves %+v", j.leaves)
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

// A second join that finds the account in the channel already keeps the
// channel as joined for this feature, so dropping the source still leaves it.
func TestArchSecondJoinKeepsJoinedByFeature(t *testing.T) {
	ctx := context.Background()
	f, pc, j := archOpen(t)
	f.archCandidates(pc, "fake_twice")
	src := f.archSource(f.owner, "fake_twice")
	f.archDecide(pc, src.ID, ArchApprove)
	for _, byFeature := range []bool{true, false} {
		if err := f.svc.RecordArchChannel(ctx, f.owner, src.ID, ArchChannel{ChatID: 9001, ByFeature: byFeature}); err != nil {
			t.Fatal(err)
		}
	}
	if s := f.archSource(f.owner, "fake_twice"); !s.JoinedByFeature || s.ChatID == nil || *s.ChatID != 9001 {
		t.Fatalf("joined by feature lost %+v", s)
	}
	f.archDecide(pc, src.ID, ArchDrop)
	if _, leaves := j.counts(); leaves != 1 || j.leaves[0].ChatID != 9001 {
		t.Fatalf("leaves %+v", j.leaves)
	}
}

// The owner approving a source whose join failed asks to join it again.
func TestArchOwnerApprovalAsksAFailedJoinAgain(t *testing.T) {
	ctx := context.Background()
	f, pc, j := archOpen(t)
	f.archCandidates(pc, "fake_failed")
	src := f.archSource(f.owner, "fake_failed")
	f.archDecide(pc, src.ID, ArchApprove)
	if err := f.svc.RecordArchChannel(ctx, f.owner, src.ID, ArchChannel{Error: "join_failed"}); err != nil {
		t.Fatal(err)
	}
	if s := f.archSource(f.owner, "fake_failed"); s.ReadState != ArchReadError || s.State != ArchTrial {
		t.Fatalf("failed %+v", s)
	}
	if _, err := f.svc.OverrideArchSource(ctx, Viewer{f.owner}, src.ID, ArchApprove, ""); err != nil {
		t.Fatal(err)
	}
	if joins, _ := j.counts(); joins != 2 || j.joins[1].SourceID != src.ID {
		t.Fatalf("joins %+v", j.joins)
	}
	s := f.archSource(f.owner, "fake_failed")
	if s.ReadState != ArchReadWaitingJoin || s.Error != "" || s.JoinRequestedAt == nil || !s.JoinRequestedAt.Equal(f.clock) {
		t.Fatalf("not waiting again %+v", s)
	}
	// A join still on its way is not asked twice.
	if _, err := f.svc.OverrideArchSource(ctx, Viewer{f.owner}, src.ID, ArchApprove, ""); err != nil {
		t.Fatal(err)
	}
	if joins, _ := j.counts(); joins != 2 {
		t.Fatalf("asked twice %+v", j.joins)
	}
}

// A leave that did not happen is asked again by the housekeeping round, at
// most once an hour per source, until the channel is left.
func TestArchLeavesAskedAgain(t *testing.T) {
	ctx := context.Background()
	f, pc, j := archOpen(t)
	f.archCandidates(pc, "fake_leave", "fake_mine")
	leave, mine := f.archSource(f.owner, "fake_leave"), f.archSource(f.owner, "fake_mine")
	f.archDecide(pc, leave.ID, ArchApprove)
	f.archDecide(pc, mine.ID, ArchApprove)
	if err := f.svc.RecordArchChannel(ctx, f.owner, leave.ID, ArchChannel{ChatID: 9101, ByFeature: true}); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.RecordArchChannel(ctx, f.owner, mine.ID, ArchChannel{ChatID: 9102, ByFeature: false}); err != nil {
		t.Fatal(err)
	}
	f.archDecide(pc, leave.ID, ArchDrop)
	f.archDecide(pc, mine.ID, ArchDrop)
	if _, leaves := j.counts(); leaves != 1 {
		t.Fatalf("leaves %+v", j.leaves)
	}
	// Just asked: not again within the hour.
	if n, err := f.svc.retryArchLeaves(ctx); err != nil || n != 0 {
		t.Fatalf("asked again at once %d %v", n, err)
	}
	f.clock = f.clock.Add(ArchLeaveRetryAfter + time.Minute)
	if n, err := f.svc.retryArchLeaves(ctx); err != nil || n != 1 {
		t.Fatalf("asked again %d %v", n, err)
	}
	if _, leaves := j.counts(); leaves != 2 || j.leaves[1].SourceID != leave.ID || j.leaves[1].ChatID != 9101 || j.leaves[1].Ref != "fake_leave" {
		t.Fatalf("leaves %+v", j.leaves)
	}
	if n, err := f.svc.retryArchLeaves(ctx); err != nil || n != 0 {
		t.Fatalf("asked twice in the hour %d %v", n, err)
	}
	// Left: never asked again; the owner's own channel never at all.
	if err := f.svc.RecordArchChannel(ctx, f.owner, leave.ID, ArchChannel{}); err != nil {
		t.Fatal(err)
	}
	f.clock = f.clock.Add(ArchLeaveRetryAfter + time.Minute)
	if n, err := f.svc.retryArchLeaves(ctx); err != nil || n != 0 {
		t.Fatalf("asked after it was left %d %v", n, err)
	}
	if s := f.archSource(f.owner, "fake_leave"); s.ChatID != nil || s.JoinedByFeature {
		t.Fatalf("left source %+v", s)
	}
}

// A join that never reached Telegram gives the place back to the day it
// was taken on, not to the day of its result.
func TestArchJoinPlaceGivenBackToItsDay(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	f.archCandidates(pc, "fake_day_one", "fake_day_two")
	first := f.archSource(f.owner, "fake_day_one")
	f.archDecide(pc, first.ID, ArchApprove)
	dayOne := archDayStart(f.clock)
	f.clock = f.clock.Add(24 * time.Hour)
	f.archDecide(pc, f.archSource(f.owner, "fake_day_two").ID, ArchApprove)
	dayTwo := archDayStart(f.clock)
	if err := f.svc.RecordArchChannel(ctx, f.owner, first.ID, ArchChannel{Error: ArchJoinSyncOff}); err != nil {
		t.Fatal(err)
	}
	count := func(day time.Time) int {
		return f.count(`SELECT coalesce((SELECT count FROM kb.arch_joins WHERE owner_id = $1 AND joined_on = $2::date), 0)`, f.owner, day)
	}
	if one, two := count(dayOne), count(dayTwo); one != 0 || two != 1 {
		t.Fatalf("day one %d, day two %d", one, two)
	}
}

// The reader is told every source in any state, by kind and ref.
func TestArchReadingKnowsEverySource(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	f.archCandidates(pc, "fake_known_a", "fake_known_b", "fake_known_c")
	f.archDecide(pc, f.archSource(f.owner, "fake_known_a").ID, ArchReject)
	f.archDecide(pc, f.archSource(f.owner, "fake_known_b").ID, ArchLater)
	r, err := f.svc.ArchSourcesForReader(ctx, Viewer{f.owner}, pc)
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Known) != 3 || r.Known[0] != (ArchKnownSource{Kind: ArchKindTelegram, Ref: "fake_known_a"}) || len(r.Sources) != 1 {
		t.Fatalf("reading %+v", r)
	}
	mac := f.machine(f.owner, "mac", 2)
	if r, err := f.svc.ArchSourcesForReader(ctx, Viewer{f.owner}, mac); err != nil || r.Reader || len(r.Known) != 0 {
		t.Fatalf("another machine %+v %v", r, err)
	}
}
