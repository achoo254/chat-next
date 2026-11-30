package replyassist

import (
	"context"
	"slices"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
)

// runs adds n runs of the owner on the Asia/Saigon day of the fixture's
// clock, strong-model runs when opus.
func (f *fixture) runs(n int, opus bool) {
	f.t.Helper()
	f.exec(`INSERT INTO reply_analysis_runs (owner_id, chat_id, machine_id, day, visible_from_seq, opus, deep)
		SELECT $1::bigint, $2::bigint, 1, $3::date, 0, $4::boolean, false FROM generate_series(1, $5::int)`, f.owner, dmChat, f.svc.today(), opus, n)
}

// Each level of each cap is warned of once per Asia/Saigon day, at 80% and
// at 100%; a new day warns again.
func TestCapWarningsOncePerLevelPerDay(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	r, n := f.newReminders(t)
	if _, err := f.svc.SetReplySettings(ctx, f.owner, &appv1.ReplySettings{DailyCap: 10, OpusCap: 5}); err != nil {
		t.Fatal(err)
	}
	pass := func() []string {
		t.Helper()
		if err := r.WarnCaps(ctx); err != nil {
			t.Fatal(err)
		}
		return n.take()
	}

	f.runs(7, false)
	if sent := pass(); len(sent) != 0 {
		t.Fatalf("below 80%%: %q", sent)
	}
	f.runs(1, false)
	want := "Trợ lý trả lời đã dùng 8/10 lượt phân tích hôm nay (80%)."
	if sent := pass(); !slices.Equal(sent, []string{want}) {
		t.Fatalf("80%% = %q", sent)
	}
	if sent := pass(); len(sent) != 0 {
		t.Fatalf("80%% twice: %q", sent)
	}
	if n.raised != 1 || len(n.pushes) != 1 {
		t.Fatalf("raised %d, pushes %d", n.raised, len(n.pushes))
	}

	// The strong model's cap is weighed on its own: 4 of 5 is 80%, and the
	// same runs bring the day to 100%.
	f.runs(2, true)
	sent := pass()
	if len(sent) != 1 || sent[0] != "Trợ lý trả lời đã dùng hết 10 lượt phân tích hôm nay. Ngày mai dùng tiếp, hoặc tăng trần trong Cài đặt." {
		t.Fatalf("100%% = %q", sent)
	}
	f.runs(2, true)
	if sent := pass(); !slices.Equal(sent, []string{"Trợ lý trả lời đã dùng 4/5 lượt phân tích kỹ (Opus) hôm nay (80%)."}) {
		t.Fatalf("opus 80%% = %q", sent)
	}
	if got := f.count(`SELECT count(*) FROM reply_cap_warnings WHERE owner_id = $1`, f.owner); got != 3 {
		t.Fatalf("warnings recorded = %d", got)
	}

	// 23:59 in Saigon is still the same day; one minute after midnight is a
	// new day with its own warnings.
	f.clock = time.Date(2026, 11, 29, 16, 59, 0, 0, time.UTC)
	if sent := pass(); len(sent) != 0 {
		t.Fatalf("same day: %q", sent)
	}
	f.clock = time.Date(2026, 11, 29, 17, 1, 0, 0, time.UTC)
	if sent := pass(); len(sent) != 0 {
		t.Fatalf("new day without runs: %q", sent)
	}
	f.runs(8, false)
	if sent := pass(); !slices.Equal(sent, []string{want}) {
		t.Fatalf("new day 80%% = %q", sent)
	}

	// Two days on, the first day's records are pruned.
	f.clock = f.clock.Add(48 * time.Hour)
	if err := r.WarnCaps(ctx); err != nil {
		t.Fatal(err)
	}
	if got := f.count(`SELECT count(*) FROM reply_cap_warnings WHERE day = '2026-11-29'`); got != 0 {
		t.Fatalf("old warnings kept: %d", got)
	}
}

// A cap lowered past both levels warns once, of the higher; a cap raised
// again does not repeat a level of the day.
func TestCapWarningsAfterTheCapChanges(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	r, n := f.newReminders(t)
	f.runs(10, false)
	if err := r.WarnCaps(ctx); err != nil || len(n.take()) != 0 {
		t.Fatalf("default cap: %v", err)
	}
	if _, err := f.svc.SetReplySettings(ctx, f.owner, &appv1.ReplySettings{DailyCap: 10, OpusCap: 0}); err != nil {
		t.Fatal(err)
	}
	if err := r.WarnCaps(ctx); err != nil {
		t.Fatal(err)
	}
	if sent := n.take(); len(sent) != 1 || n.raised != 1 {
		t.Fatalf("lowered cap = %q", sent)
	}
	if _, err := f.svc.SetReplySettings(ctx, f.owner, &appv1.ReplySettings{DailyCap: 12, OpusCap: 0}); err != nil {
		t.Fatal(err)
	}
	if err := r.WarnCaps(ctx); err != nil || len(n.take()) != 0 {
		t.Fatalf("raised cap warned again: %v", err)
	}
}

func TestReachedPercents(t *testing.T) {
	for _, c := range []struct {
		runs, limit int
		want        []int
	}{
		{0, 0, nil}, {3, 0, nil}, {0, 10, nil}, {7, 10, nil}, {8, 10, []int{80}}, {10, 10, []int{80, 100}},
		{12, 15, []int{80}}, {11, 15, nil}, {1, 1, []int{80, 100}}, {48, 60, []int{80}}, {60, 60, []int{80, 100}},
	} {
		if got := reachedPercents(c.runs, c.limit); !slices.Equal(got, c.want) {
			t.Errorf("reachedPercents(%d, %d) = %v, want %v", c.runs, c.limit, got, c.want)
		}
	}
	u := usage{DailyCap: 10, OpusCap: 5, Runs: 10, OpusRuns: 4}
	text := capText(reminderCopyOf("en"), u, []capLevel{{capDaily, 80}, {capDaily, 100}, {capOpus, 80}})
	if text != "The reply assistant used all 10 analyses of today. It goes on tomorrow, or raise the cap in Settings.\n"+
		"The reply assistant used 4 of 5 deep analyses (Opus) today (80%)." {
		t.Fatalf("text = %q", text)
	}
}
