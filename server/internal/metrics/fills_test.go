package metrics

import (
	"math/big"
	"testing"
	"time"
)

// Every number below is made up.

func TestFillDays(t *testing.T) {
	r := func(s string) *big.Rat { return mustRat(s) }
	daily := map[time.Time]*big.Rat{
		day(2026, 10, 30): r("5"),
		day(2026, 11, 2):  r("4"),
		day(2026, 11, 3):  r("6"),
		day(2026, 11, 5):  r("2"),
	}
	totals := []dayValue{
		{start: day(2026, 10, 29), value: r("40"), sourceID: 1, rawItemID: 7},
		{start: day(2026, 10, 31), value: r("48"), sourceID: 1, rawItemID: 8},
		{start: day(2026, 11, 1), value: r("3"), sourceID: 1, rawItemID: 9},
		// The report of the 3rd carries both: its total resets the sum.
		{start: day(2026, 11, 3), value: r("14"), sourceID: 1, rawItemID: 10},
		{start: day(2026, 11, 8), value: r("20"), sourceID: 1, rawItemID: 11},
		{start: day(2026, 11, 9), value: r("19"), sourceID: 1, rawItemID: 12},
	}
	got := fillDays(daily, totals)
	want := []struct {
		day   time.Time
		value string
		raw   int64
	}{
		{day(2026, 10, 29), "40", 7}, // no daily value before it in October
		{day(2026, 10, 31), "3", 8},  // 48 - (40 + 5)
		{day(2026, 11, 1), "3", 9},   // a new month starts from zero
		{day(2026, 11, 8), "4", 11},  // 20 - (14 + 2): one value for the days between
		{day(2026, 11, 9), "-1", 12}, // a total that went down gives a negative day
	}
	if len(got) != len(want) {
		t.Fatalf("filled %d days: %+v", len(got), got)
	}
	for i, w := range want {
		g := got[i]
		if !g.start.Equal(w.day) || formatRat(g.value) != w.value || g.rawItemID != w.raw || g.sourceID != 1 {
			t.Fatalf("day %d: %v %s %d, want %v %s %d", i, g.start, formatRat(g.value), g.rawItemID, w.day, w.value, w.raw)
		}
	}
	if fillDays(daily, nil) != nil {
		t.Fatal("filled without totals")
	}
}

// A daily metric filling from a running total gets the missing days as
// points marked derived; a value read or typed for such a day replaces it,
// and the later filled days follow.
func TestFillFromRunningTotal(t *testing.T) {
	f := newValuesFixture(t)
	daily := f.metric(MetricInput{Name: "Revenue", Unit: "tr", Period: "day"})
	total := f.metric(MetricInput{Name: "Revenue to date", Unit: "tr", Period: "day", Aggregate: "last"})
	t0 := time.Now().Add(-time.Hour)
	f.put(daily.ID, f.s1, day(2026, 11, 2), "4", t0)
	f.put(total.ID, f.s1, day(2026, 11, 1), "3", t0)
	f.put(total.ID, f.s1, day(2026, 11, 3), "12", t0)

	filled := func() map[string]string {
		t.Helper()
		rows, err := f.st.Pool().Query(f.ctx, `
			SELECT to_char(period_start AT TIME ZONE 'Asia/Saigon', 'MM-DD'), value::text FROM metrics.points
			WHERE metric_id = $1 AND derived`, daily.ID)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		out := map[string]string{}
		for rows.Next() {
			var d, v string
			if err := rows.Scan(&d, &v); err != nil {
				t.Fatal(err)
			}
			out[d] = formatRat(mustRat(v))
		}
		return out
	}

	// Not filling yet.
	if err := refreshFills(f.ctx, f.st.Pool(), total.ID); err != nil {
		t.Fatal(err)
	}
	if got := filled(); len(got) != 0 {
		t.Fatalf("filled before the setting: %v", got)
	}
	if _, err := f.st.Pool().Exec(f.ctx, `UPDATE metrics.metrics SET fill_from = $2 WHERE id = $1`, daily.ID, total.ID); err != nil {
		t.Fatal(err)
	}
	if err := refreshFills(f.ctx, f.st.Pool(), total.ID); err != nil {
		t.Fatal(err)
	}
	if got := filled(); len(got) != 2 || got["11-01"] != "3" || got["11-03"] != "5" {
		t.Fatalf("filled: %v", got)
	}
	// The month adds up to the last total.
	if row := f.overviewRow("month", midNov, daily.ID); row.Value != "12" {
		t.Fatalf("month: %+v", row)
	}

	// A value typed for the 1st replaces the filled one; the report's own
	// total of that day still holds the sum, so the 3rd stays.
	if _, err := f.svc.SetPoint(f.ctx, f.a, daily.ID, f.s1, day(2026, 11, 1), "2"); err != nil {
		t.Fatal(err)
	}
	if got := filled(); len(got) != 1 || got["11-03"] != "5" {
		t.Fatalf("after typing: %v", got)
	}

	// Deleting the running total stops the filling.
	if err := f.svc.DeleteMetric(f.ctx, f.a, total.ID); err != nil {
		t.Fatal(err)
	}
	if got := filled(); len(got) != 0 {
		t.Fatalf("after deleting the total: %v", got)
	}
}
