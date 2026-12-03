package metrics

import (
	"math"
	"strconv"
	"testing"
	"time"
)

// Every number below is made up.

// A period still running compares like for like: the period before (and a
// year before) up to the same day offset, never the whole of it.
func TestRunningPeriodComparesLikeForLike(t *testing.T) {
	f := newValuesFixture(t)
	now := time.Date(2026, 12, 3, 10, 0, 0, 0, saigon)
	f.svc.now = func() time.Time { return now }
	t0 := now.Add(-time.Hour)

	// A daily sum: 10 every day of November, December 2025 at 8 a day,
	// December 2026 so far (1–2) at 10.
	sum := f.metric(MetricInput{Name: "Orders", Period: "day", Aggregate: "sum"})
	// A daily reading of a month-to-date figure: day d of November reads
	// d × 10; December reads 12 then 25.
	mtd := f.metric(MetricInput{Name: "Month to date", Period: "day", Aggregate: "last"})
	for d := 1; d <= 30; d++ {
		f.put(sum.ID, f.s1, day(2026, 11, d), "10", t0)
		f.put(mtd.ID, f.s1, day(2026, 11, d), strconv.Itoa(d*10), t0)
	}
	for d := 1; d <= 31; d++ {
		f.put(sum.ID, f.s1, day(2025, 12, d), "8", t0)
	}
	f.put(sum.ID, f.s1, day(2026, 12, 1), "10", t0)
	f.put(sum.ID, f.s1, day(2026, 12, 2), "10", t0)
	f.put(mtd.ID, f.s1, day(2026, 12, 1), "12", t0)
	f.put(mtd.ID, f.s1, day(2026, 12, 2), "25", t0)

	r := f.overviewRow("month", now, sum.ID)
	if r.Value != "20" || !r.Previous.Available || math.Abs(r.Previous.Percent) > 1e-9 {
		t.Fatalf("sum, 1–2 Dec against 1–2 Nov: %+v", r)
	}
	if !r.YearAgo.Available || math.Abs(r.YearAgo.Percent-25) > 1e-9 {
		t.Fatalf("sum, 1–2 Dec against 1–2 Dec a year before: %+v", r.YearAgo)
	}
	r = f.overviewRow("month", now, mtd.ID)
	if r.Value != "25" || !r.Previous.Available || math.Abs(r.Previous.Percent-25) > 1e-9 {
		t.Fatalf("last value, 2 Dec against 2 Nov: %+v", r)
	}
	// A period that is over compares in full, as before.
	if r := f.overviewRow("month", day(2026, 11, 15), sum.ID); r.Value != "300" || r.Previous.Available {
		t.Fatalf("November in full: %+v", r)
	}

	// A month metric running has no like-for-like base: no change at all.
	month := f.metric(MetricInput{Name: "Signups", Period: "month"})
	f.put(month.ID, f.s1, day(2026, 11, 1), "100", t0)
	f.put(month.ID, f.s1, day(2026, 12, 1), "9", t0)
	if r := f.overviewRow("month", now, month.ID); r.Value != "9" || r.Previous.Available || r.YearAgo.Available {
		t.Fatalf("running month metric: %+v", r)
	}
	if r := f.overviewRow("month", day(2026, 11, 15), month.ID); r.Value != "100" {
		t.Fatalf("November of the month metric: %+v", r)
	}
}

// The swing alert never fires for a period still running, and an alert
// opened before for one closes at the next check.
func TestSwingSkipsRunningPeriod(t *testing.T) {
	f := newValuesFixture(t)
	now := time.Date(2026, 12, 3, 10, 0, 0, 0, saigon)
	f.svc.now = func() time.Time { return now }
	month := f.metric(MetricInput{Name: "Signups", Period: "month"})
	f.put(month.ID, f.s1, day(2026, 11, 1), "100", now)
	f.put(month.ID, f.s1, day(2026, 12, 1), "9", now)
	dec := day(2026, 12, 1)
	if _, err := f.st.Pool().Exec(f.ctx, `INSERT INTO metrics.alerts (board_id, kind, metric_id, period_start) VALUES ($1, 'swing', $2, $3)`,
		f.board, month.ID, dec); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.CheckAlerts(f.ctx, f.board); err != nil {
		t.Fatal(err)
	}
	if got := f.openAlerts(); got[AlertSwing] != 0 {
		t.Fatalf("swing on a running month: %v", got)
	}

	// A day that is over still swings against the day before.
	daily := f.metric(MetricInput{Name: "Orders", Period: "day"})
	f.put(daily.ID, f.s1, day(2026, 12, 1), "100", now)
	f.put(daily.ID, f.s1, day(2026, 12, 2), "40", now)
	if err := f.svc.CheckAlerts(f.ctx, f.board); err != nil {
		t.Fatal(err)
	}
	if got := f.openAlerts(); got[AlertSwing] != 1 {
		t.Fatalf("swing on a day that is over: %v", got)
	}
	// Once the new month is over the month swings again (-91%).
	now = time.Date(2027, 1, 2, 10, 0, 0, 0, saigon)
	if err := f.svc.CheckAlerts(f.ctx, f.board); err != nil {
		t.Fatal(err)
	}
	if got := f.openAlerts(); got[AlertSwing] != 2 {
		t.Fatalf("swing once December is over: %v", got)
	}
}
