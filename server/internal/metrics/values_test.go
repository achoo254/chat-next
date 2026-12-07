package metrics

import (
	"context"
	"errors"
	"fmt"
	"math"
	"sync"
	"testing"
	"time"

	"app.local/server/internal/metrics/reader"
	"app.local/server/internal/push"
	"github.com/jackc/pgx/v5"
)

// Every number below is made up.

func day(y, m, d int) time.Time { return time.Date(y, time.Month(m), d, 0, 0, 0, 0, saigon) }

type valuesFixture struct {
	*fixture
	board, s1, s2 int64
}

func newValuesFixture(t *testing.T) *valuesFixture {
	f := &valuesFixture{fixture: newFixture(t)}
	b, err := f.svc.CreateBoard(f.ctx, f.a, "Sales", "")
	if err != nil {
		t.Fatal(err)
	}
	f.board = b.ID
	f.s1, f.s2 = f.source("Report bot"), f.source("Sheet")
	return f
}

func (f *valuesFixture) source(name string) int64 {
	f.t.Helper()
	var id int64
	if err := f.st.Pool().QueryRow(f.ctx, `INSERT INTO metrics.sources (board_id, kind, name, chat_id) VALUES ($1, 'chat', $2, 1) RETURNING id`, f.board, name).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

func (f *valuesFixture) metric(in MetricInput) Metric {
	f.t.Helper()
	m, err := f.svc.CreateMetric(f.ctx, f.a, f.board, in, "")
	if err != nil {
		f.t.Fatal(err)
	}
	return m
}

// put stores a value as a source would, read at readAt, and refreshes the
// conflicts like the reader does.
func (f *valuesFixture) put(metric, source int64, start time.Time, value string, readAt time.Time) {
	f.t.Helper()
	if _, err := f.st.Pool().Exec(f.ctx, `
		INSERT INTO metrics.points (metric_id, source_id, period_start, value, read_at) VALUES ($1, $2, $3, $4::text::numeric, $5)
		ON CONFLICT (metric_id, source_id, period_start) DO UPDATE SET value = EXCLUDED.value, read_at = EXCLUDED.read_at`,
		metric, source, start, value, readAt); err != nil {
		f.t.Fatal(err)
	}
	if err := refreshConflicts(f.ctx, f.st.Pool(), metric, []time.Time{start}); err != nil {
		f.t.Fatal(err)
	}
}

func (f *valuesFixture) overviewRow(view string, at time.Time, metricID int64) OverviewRow {
	f.t.Helper()
	ov, err := f.svc.GetOverview(f.ctx, f.a, f.board, view, at)
	if err != nil {
		f.t.Fatal(err)
	}
	for _, r := range ov.Rows {
		if r.Metric.ID == metricID {
			return r
		}
	}
	f.t.Fatalf("metric %d not in the overview", metricID)
	return OverviewRow{}
}

var midNov = day(2026, 11, 15).Add(12 * time.Hour)

func TestConflictRules(t *testing.T) {
	f := newValuesFixture(t)
	m := f.metric(MetricInput{Name: "Revenue", Unit: "tr", Period: "month"})
	if m.Aggregate != "sum" || m.ConflictRule != "latest" || m.ConflictThreshold != "0.5" || m.SwingThreshold != "30" {
		t.Fatalf("defaults %+v", m)
	}
	t0 := time.Now().Add(-time.Hour)
	f.put(m.ID, f.s1, day(2026, 11, 1), "100", t0)
	f.put(m.ID, f.s2, day(2026, 11, 1), "103", t0.Add(time.Minute))

	// Latest: the value read last.
	row := f.overviewRow("month", midNov, m.ID)
	if row.Value != "103" || !row.Conflict || len(row.Sources) != 2 || row.Sources[0].Value != "100" || row.Sources[1].Value != "103" {
		t.Fatalf("latest: %+v", row)
	}
	conflicts, _, err := f.svc.ListPoints(f.ctx, f.a, PointFilter{BoardID: f.board, ConflictsOnly: true})
	if err != nil || len(conflicts) != 2 || !conflicts[0].Conflict {
		t.Fatalf("conflicts only: %+v %v", conflicts, err)
	}

	// Prefer the first source.
	in := MetricInput{Name: "Revenue", Unit: "tr", Period: "month", ConflictRule: "prefer_source", PreferredSourceID: f.s1}
	if _, err := f.svc.UpdateMetric(f.ctx, f.a, m.ID, in); err != nil {
		t.Fatal(err)
	}
	if row := f.overviewRow("month", midNov, m.ID); row.Value != "100" {
		t.Fatalf("prefer source: %+v", row)
	}
	// The preferred source has no value for December: the latest shows.
	f.put(m.ID, f.s2, day(2026, 12, 1), "7", t0)
	if row := f.overviewRow("month", day(2026, 12, 2), m.ID); row.Value != "7" {
		t.Fatalf("prefer source without a value: %+v", row)
	}

	// A threshold above the spread (3%) clears the conflict.
	in.ConflictThreshold = "5"
	if _, err := f.svc.UpdateMetric(f.ctx, f.a, m.ID, in); err != nil {
		t.Fatal(err)
	}
	if row := f.overviewRow("month", midNov, m.ID); row.Conflict {
		t.Fatalf("conflict above the threshold: %+v", row)
	}
	// Equal values are no conflict even at threshold 0.
	in.ConflictThreshold = "0"
	if _, err := f.svc.UpdateMetric(f.ctx, f.a, m.ID, in); err != nil {
		t.Fatal(err)
	}
	f.put(m.ID, f.s1, day(2026, 10, 1), "50", t0)
	f.put(m.ID, f.s2, day(2026, 10, 1), "50.0", t0)
	if row := f.overviewRow("month", day(2026, 10, 5), m.ID); row.Conflict {
		t.Fatalf("equal values: %+v", row)
	}

	// Unit and period stay while values exist; prefer_source needs a source of the board.
	if _, err := f.svc.UpdateMetric(f.ctx, f.a, m.ID, MetricInput{Name: "Revenue", Unit: "tỷ", Period: "month"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("unit change with values: %v", err)
	}
	if _, err := f.svc.CreateMetric(f.ctx, f.a, f.board, MetricInput{Name: "X", Period: "month", ConflictRule: "prefer_source"}, ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("prefer_source without a source: %v", err)
	}
	if _, err := f.svc.CreateMetric(f.ctx, f.a, f.board, MetricInput{Name: "Revenue", Period: "month"}, ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("duplicate name: %v", err)
	}
	for name, in := range map[string]MetricInput{
		"period":    {Name: "Y", Period: "year"},
		"aggregate": {Name: "Y", Period: "day", Aggregate: "avg"},
		"target":    {Name: "Y", Period: "day", Target: "1e3"},
		"swing 0":   {Name: "Y", Period: "day", SwingThreshold: "0"},
		"conflict":  {Name: "Y", Period: "day", ConflictThreshold: "101"},
	} {
		if _, err := f.svc.CreateMetric(f.ctx, f.a, f.board, in, ""); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestRollupsAndChanges(t *testing.T) {
	f := newValuesFixture(t)
	t0 := time.Now().Add(-time.Hour)
	sum := f.metric(MetricInput{Name: "Orders", Period: "day", Aggregate: "sum"})
	last := f.metric(MetricInput{Name: "Balance", Period: "day", Aggregate: "last"})
	for i, v := range []string{"10", "20", "30.5"} {
		f.put(sum.ID, f.s1, day(2026, 11, 2+i), v, t0)
		f.put(last.ID, f.s1, day(2026, 11, 2+i), v, t0)
	}
	f.put(sum.ID, f.s1, day(2026, 10, 30), "5", t0)
	f.put(last.ID, f.s1, day(2026, 10, 30), "5", t0)
	f.put(sum.ID, f.s1, day(2026, 2, 10), "1", t0)

	if r := f.overviewRow("month", midNov, sum.ID); r.Value != "60.5" || r.YearToDate != "66.5" || r.Period != "month" {
		t.Fatalf("sum month: %+v", r)
	}
	if r := f.overviewRow("month", midNov, last.ID); r.Value != "30.5" || r.YearToDate != "30.5" {
		t.Fatalf("last month: %+v", r)
	}
	// 2026-11-02 is a Monday: that week holds the three days.
	if r := f.overviewRow("week", day(2026, 11, 4), sum.ID); r.Value != "60.5" || !r.Start.Equal(day(2026, 11, 2)) {
		t.Fatalf("sum week: %+v", r)
	}
	if r := f.overviewRow("quarter", midNov, sum.ID); r.Value != "65.5" {
		t.Fatalf("sum quarter: %+v", r)
	}
	if r := f.overviewRow("day", day(2026, 11, 3), sum.ID); r.Value != "20" || r.Previous.Percent != 100 || !r.Previous.Available {
		t.Fatalf("day: %+v", r)
	}

	// The month before is 0: "new", never an infinite percentage.
	month := f.metric(MetricInput{Name: "Signups", Period: "month", Target: "200"})
	f.put(month.ID, f.s1, day(2026, 10, 1), "0", t0)
	f.put(month.ID, f.s1, day(2026, 11, 1), "50", t0)
	f.put(month.ID, f.s1, day(2025, 11, 1), "40", t0)
	r := f.overviewRow("month", midNov, month.ID)
	if !r.Previous.Available || !r.Previous.New || math.IsInf(r.Previous.Percent, 0) || r.Previous.Percent != 0 {
		t.Fatalf("after a zero month: %+v", r.Previous)
	}
	if !r.YearAgo.Available || r.YearAgo.New || math.Abs(r.YearAgo.Percent-25) > 1e-9 {
		t.Fatalf("year on year: %+v", r.YearAgo)
	}
	if r.TargetPercent == nil || math.Abs(*r.TargetPercent-25) > 1e-9 {
		t.Fatalf("target: %v", r.TargetPercent)
	}
	// No month before at all: no change.
	if r := f.overviewRow("month", day(2025, 11, 3), month.ID); r.Previous.Available {
		t.Fatalf("no month before: %+v", r.Previous)
	}
	// Viewed by quarter, a summed month metric has no target percent.
	if r := f.overviewRow("quarter", midNov, month.ID); r.TargetPercent != nil || r.Value != "50" {
		t.Fatalf("quarter of a month metric: %+v", r)
	}
	// A finer view shows the metric's own period.
	if r := f.overviewRow("day", midNov, month.ID); r.Period != "month" || r.Value != "50" {
		t.Fatalf("finer view: %+v", r)
	}
	if _, err := f.svc.GetOverview(f.ctx, f.a, f.board, "point", midNov); !errors.Is(err, ErrInvalid) {
		t.Fatalf("point view: %v", err)
	}
	if got := changeOf(mustRat("0"), mustRat("0")); !got.Available || got.New || got.Percent != 0 {
		t.Fatalf("0 after 0: %+v", got)
	}
}

func TestManualValues(t *testing.T) {
	f := newValuesFixture(t)
	m := f.metric(MetricInput{Name: "Revenue", Period: "month"})
	f.put(m.ID, f.s1, day(2026, 11, 1), "100", time.Now().Add(-time.Hour))
	p, err := f.svc.SetPoint(f.ctx, f.a, m.ID, f.s1, day(2026, 11, 20), "120.50")
	if err != nil || p.Value != "120.5" || !p.Manual || !p.PeriodStart.Equal(day(2026, 11, 1)) {
		t.Fatalf("set: %+v %v", p, err)
	}
	edits, err := f.svc.ListPointEdits(f.ctx, f.a, p.ID)
	if err != nil || len(edits) != 1 || edits[0].OldValue != "100" || edits[0].NewValue != "120.5" || edits[0].ByUser != f.a || edits[0].BySource != 0 {
		t.Fatalf("edits: %+v %v", edits, err)
	}
	// Typing the same value again records nothing.
	if _, err := f.svc.SetPoint(f.ctx, f.a, m.ID, f.s1, day(2026, 11, 2), "120.5"); err != nil {
		t.Fatal(err)
	}
	if edits, _ := f.svc.ListPointEdits(f.ctx, f.a, p.ID); len(edits) != 1 {
		t.Fatalf("%d edits after the same value", len(edits))
	}
	// A new value typed by hand for an empty period.
	fresh, err := f.svc.SetPoint(f.ctx, f.a, m.ID, f.s2, day(2026, 9, 9), "7")
	if err != nil || !fresh.Manual {
		t.Fatalf("new value: %+v %v", fresh, err)
	}
	// A source reading the period again leaves the typed value alone.
	st := &sourceState{ref: SourceRef{ID: f.s1}}
	if err := pgx.BeginFunc(f.ctx, f.st.Pool(), func(tx pgx.Tx) error {
		return st.writePoints(f.ctx, tx, 0, 1, []newPoint{{metricID: m.ID, start: day(2026, 11, 1), value: "999"}}, false, false)
	}); err != nil {
		t.Fatal(err)
	}
	list, _, err := f.svc.ListPoints(f.ctx, f.a, PointFilter{BoardID: f.board, MetricID: m.ID, SourceID: f.s1})
	if err != nil || len(list) != 1 || list[0].Value != "120.5" {
		t.Fatalf("after a source read: %+v %v", list, err)
	}
	for name, v := range map[string]string{"text": "abc", "exponent": "1e3", "comma": "1,5"} {
		if _, err := f.svc.SetPoint(f.ctx, f.a, m.ID, f.s1, day(2026, 11, 1), v); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// fakeNotifier records the pushes.
type fakeNotifier struct {
	mu    sync.Mutex
	sent  []push.MetricAlertNotice
	users []int64
}

func (n *fakeNotifier) NotifyMetricAlert(_ context.Context, userID int64, notice push.MetricAlertNotice) (int, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.sent, n.users = append(n.sent, notice), append(n.users, userID)
	return 1, nil
}

func (f *valuesFixture) item(source int64, ref string, at time.Time, status string) {
	f.t.Helper()
	if _, err := f.st.Pool().Exec(f.ctx, `
		INSERT INTO metrics.raw_items (source_id, external_ref, received_at, digest, status) VALUES ($1, $2, $3, sha256(convert_to($2, 'UTF8')), $4)`,
		source, ref, at, status); err != nil {
		f.t.Fatal(err)
	}
	if _, err := f.st.Pool().Exec(f.ctx, `UPDATE metrics.sources SET last_item_at = greatest(coalesce(last_item_at, $2), $2) WHERE id = $1`, source, at); err != nil {
		f.t.Fatal(err)
	}
}

func (f *valuesFixture) openAlerts() map[string]int {
	f.t.Helper()
	list, err := f.svc.ListAlerts(f.ctx, f.a, f.board, false)
	if err != nil {
		f.t.Fatal(err)
	}
	out := map[string]int{}
	for _, a := range list {
		out[a.Kind]++
	}
	return out
}

func TestAlerts(t *testing.T) {
	f := newValuesFixture(t)
	notifier := &fakeNotifier{}
	f.svc.SetAlertNotifier(notifier)
	now := time.Date(2026, 12, 3, 12, 0, 0, 0, saigon)
	f.svc.now = func() time.Time { return now }

	// Silence: hourly items, the last one 5 hours ago (twice the median is 2 hours).
	for i := range 5 {
		f.item(f.s1, fmt.Sprintf("s1:%d", i), now.Add(-time.Duration(9-i)*time.Hour), "read")
	}
	if err := f.svc.CheckAlerts(f.ctx, f.board); err != nil {
		t.Fatal(err)
	}
	if got := f.openAlerts(); got[AlertSilence] != 1 {
		t.Fatalf("silence not opened: %v", got)
	}
	var status string
	if err := f.st.Pool().QueryRow(f.ctx, `SELECT status FROM metrics.sources WHERE id = $1`, f.s1).Scan(&status); err != nil || status != "silent" {
		t.Fatalf("source status %q %v", status, err)
	}
	// Checking again opens nothing new and pushes nothing more.
	if err := f.svc.CheckAlerts(f.ctx, f.board); err != nil {
		t.Fatal(err)
	}
	if len(notifier.sent) != 1 || notifier.sent[0].Kind != AlertSilence || notifier.users[0] != f.a || notifier.sent[0].BoardID != f.board {
		t.Fatalf("pushes: %+v", notifier.sent)
	}
	// A new item closes it.
	f.item(f.s1, "s1:new", now.Add(-10*time.Minute), "read")
	if err := f.svc.CheckAlerts(f.ctx, f.board); err != nil {
		t.Fatal(err)
	}
	if got := f.openAlerts(); got[AlertSilence] != 0 {
		t.Fatalf("silence not closed: %v", got)
	}
	if err := f.st.Pool().QueryRow(f.ctx, `SELECT status FROM metrics.sources WHERE id = $1`, f.s1).Scan(&status); err != nil || status != "ok" {
		t.Fatalf("source status after the item %q %v", status, err)
	}
	// A source with a set silence_after uses it.
	if _, err := f.st.Pool().Exec(f.ctx, `UPDATE metrics.sources SET silence_after = interval '5 minutes' WHERE id = $1`, f.s1); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.CheckAlerts(f.ctx, f.board); err != nil {
		t.Fatal(err)
	}
	if got := f.openAlerts(); got[AlertSilence] != 1 {
		t.Fatalf("silence_after not used: %v", got)
	}
	if _, err := f.st.Pool().Exec(f.ctx, `UPDATE metrics.sources SET silence_after = NULL WHERE id = $1`, f.s1); err != nil {
		t.Fatal(err)
	}

	// Swing: +50% from October to November.
	m := f.metric(MetricInput{Name: "Revenue", Period: "month"})
	f.put(m.ID, f.s1, day(2026, 10, 1), "100", now.Add(-time.Hour))
	f.put(m.ID, f.s1, day(2026, 11, 1), "150", now.Add(-time.Hour))
	if err := f.svc.CheckAlerts(f.ctx, f.board); err != nil {
		t.Fatal(err)
	}
	if got := f.openAlerts(); got[AlertSwing] != 1 || got[AlertSilence] != 0 {
		t.Fatalf("swing not opened: %v", got)
	}
	if _, err := f.svc.SetPoint(f.ctx, f.a, m.ID, f.s1, day(2026, 11, 1), "110"); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.CheckAlerts(f.ctx, f.board); err != nil {
		t.Fatal(err)
	}
	if got := f.openAlerts(); got[AlertSwing] != 0 {
		t.Fatalf("swing not closed at +10%%: %v", got)
	}
	// After a zero month a jump is "new", not a swing.
	f.put(m.ID, f.s1, day(2026, 11, 1), "0", now)
	f.put(m.ID, f.s1, day(2026, 12, 1), "80", now)
	if err := f.svc.CheckAlerts(f.ctx, f.board); err != nil {
		t.Fatal(err)
	}
	if got := f.openAlerts(); got[AlertSwing] != 0 {
		t.Fatalf("swing after zero: %v", got)
	}

	// Template error: the latest two recognised items of a source with a
	// template were unmatched.
	if _, err := f.st.Pool().Exec(f.ctx, `INSERT INTO metrics.templates (source_id, kind, spec) VALUES ($1, 'text', '{"fields":[]}')`, f.s2); err != nil {
		t.Fatal(err)
	}
	f.item(f.s2, "s2:1", now.Add(-3*time.Minute), "read")
	f.item(f.s2, "s2:2", now.Add(-2*time.Minute), "unmatched")
	f.item(f.s2, "s2:3", now.Add(-time.Minute), "ignored")
	if err := f.svc.CheckAlerts(f.ctx, f.board); err != nil {
		t.Fatal(err)
	}
	if got := f.openAlerts(); got[AlertTemplateError] != 0 {
		t.Fatalf("one unmatched item is no error: %v", got)
	}
	f.item(f.s2, "s2:4", now.Add(-30*time.Second), "unmatched")
	if err := f.svc.CheckAlerts(f.ctx, f.board); err != nil {
		t.Fatal(err)
	}
	if got := f.openAlerts(); got[AlertTemplateError] != 1 {
		t.Fatalf("template error not opened: %v", got)
	}
	f.item(f.s2, "s2:5", now, "read")
	if err := f.svc.CheckAlerts(f.ctx, f.board); err != nil {
		t.Fatal(err)
	}
	if got := f.openAlerts(); got[AlertTemplateError] != 0 {
		t.Fatalf("template error not closed: %v", got)
	}
	closed, err := f.svc.ListAlerts(f.ctx, f.a, f.board, true)
	if err != nil || len(closed) != 4 {
		t.Fatalf("all alerts: %d %v", len(closed), err)
	}
	pushed := len(notifier.sent)
	if pushed != 4 {
		t.Fatalf("%d pushes for 4 alerts", pushed)
	}

	// Pushes off: the alert opens, nothing is pushed.
	if _, err := f.svc.SetBoardSettings(f.ctx, f.a, f.board, BoardSettings{AlertPush: false}); err != nil {
		t.Fatal(err)
	}
	if set, err := f.svc.GetBoardSettings(f.ctx, f.a, f.board); err != nil || set.AlertPush {
		t.Fatalf("settings %+v %v", set, err)
	}
	f.item(f.s2, "s2:6", now.Add(time.Second), "unmatched")
	f.item(f.s2, "s2:7", now.Add(2*time.Second), "unmatched")
	if err := f.svc.CheckAlerts(f.ctx, f.board); err != nil {
		t.Fatal(err)
	}
	if got := f.openAlerts(); got[AlertTemplateError] != 1 || len(notifier.sent) != pushed {
		t.Fatalf("pushes off: %v, %d pushes", got, len(notifier.sent))
	}
}

func TestBindings(t *testing.T) {
	f := newSourceFixture(t)
	f.post(1, f.bot, f.base, novReport)
	board, err := f.svc.CreateBoard(f.ctx, f.a, "Sales", "")
	if err != nil {
		t.Fatal(err)
	}
	src, err := f.svc.CreateChatSource(f.ctx, f.a, NewChatSource{BoardID: board.ID, Name: "Bot", ChatID: reportChat}, "")
	if err != nil {
		t.Fatal(err)
	}
	tpl, err := f.svc.CreateTemplate(f.ctx, f.a, src.ID, 1, []reader.Mark{mark(t, "revenue", novReport, "3.718,4"), mark(t, "net_new", novReport, "+17")}, "")
	if err != nil {
		t.Fatal(err)
	}
	m, err := f.svc.CreateMetric(f.ctx, f.a, board.ID, MetricInput{Name: "Revenue", Unit: "tr", Period: "month"}, "m-1")
	if err != nil {
		t.Fatal(err)
	}
	f.pass() // reads with no binding: no value
	if n := f.count(`SELECT count(*) FROM metrics.points`); n != 0 {
		t.Fatalf("%d values before a binding", n)
	}
	if _, err := f.svc.SetBinding(f.ctx, f.a, m.ID, Binding{SourceID: src.ID, TemplateID: tpl.ID, FieldKey: "nope"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("unknown field: %v", err)
	}
	bound, err := f.svc.SetBinding(f.ctx, f.a, m.ID, Binding{SourceID: src.ID, TemplateID: tpl.ID, FieldKey: "revenue"})
	if err != nil || len(bound.Bindings) != 1 || bound.Bindings[0].FieldKey != "revenue" {
		t.Fatalf("bind: %+v %v", bound, err)
	}
	var reread bool
	if err := f.st.Pool().QueryRow(f.ctx, `SELECT reread FROM metrics.sources WHERE id = $1`, src.ID).Scan(&reread); err != nil || !reread {
		t.Fatalf("binding did not ask to read again: %v %v", reread, err)
	}
	f.pass()
	list, _, err := f.svc.ListPoints(f.ctx, f.a, PointFilter{BoardID: board.ID})
	if err != nil || len(list) != 1 || list[0].Value != "3718.4" {
		t.Fatalf("value after binding: %+v %v", list, err)
	}
	// Binding another field drops the old values and reads again.
	if _, err := f.svc.SetBinding(f.ctx, f.a, m.ID, Binding{SourceID: src.ID, TemplateID: tpl.ID, FieldKey: "net_new"}); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT count(*) FROM metrics.points`); n != 0 {
		t.Fatalf("%d old values kept", n)
	}
	f.pass()
	// The field was read bare: 17 converts into the metric's unit (tr).
	if list, _, _ := f.svc.ListPoints(f.ctx, f.a, PointFilter{BoardID: board.ID}); len(list) != 1 || list[0].Value != "0.000017" {
		t.Fatalf("value after rebinding: %+v", list)
	}
	unbound, err := f.svc.DeleteBinding(f.ctx, f.a, m.ID, src.ID)
	if err != nil || len(unbound.Bindings) != 0 {
		t.Fatalf("unbind: %+v %v", unbound, err)
	}
	if n := f.count(`SELECT count(*) FROM metrics.points`); n != 0 {
		t.Fatalf("%d values after unbinding", n)
	}
	if _, err := f.svc.DeleteBinding(f.ctx, f.a, m.ID, src.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unbind again: %v", err)
	}
}

// Account B never reaches A's metrics, values, alerts or settings.
func TestCatalogOwnerScope(t *testing.T) {
	f := newValuesFixture(t)
	m := f.metric(MetricInput{Name: "Revenue", Period: "month"})
	p, err := f.svc.SetPoint(f.ctx, f.a, m.ID, f.s1, day(2026, 11, 1), "5")
	if err != nil {
		t.Fatal(err)
	}
	b := f.b
	checks := map[string]func() error{
		"list metrics": func() error { _, err := f.svc.ListMetrics(f.ctx, b, f.board); return err },
		"create metric": func() error {
			_, err := f.svc.CreateMetric(f.ctx, b, f.board, MetricInput{Name: "X", Period: "day"}, "")
			return err
		},
		"update metric": func() error {
			_, err := f.svc.UpdateMetric(f.ctx, b, m.ID, MetricInput{Name: "X", Period: "month"})
			return err
		},
		"delete metric": func() error { return f.svc.DeleteMetric(f.ctx, b, m.ID) },
		"bind": func() error {
			_, err := f.svc.SetBinding(f.ctx, b, m.ID, Binding{SourceID: f.s1, TemplateID: 1, FieldKey: "x"})
			return err
		},
		"unbind":       func() error { _, err := f.svc.DeleteBinding(f.ctx, b, m.ID, f.s1); return err },
		"overview":     func() error { _, err := f.svc.GetOverview(f.ctx, b, f.board, "month", midNov); return err },
		"list points":  func() error { _, _, err := f.svc.ListPoints(f.ctx, b, PointFilter{BoardID: f.board}); return err },
		"set point":    func() error { _, err := f.svc.SetPoint(f.ctx, b, m.ID, f.s1, day(2026, 11, 1), "9"); return err },
		"point edits":  func() error { _, err := f.svc.ListPointEdits(f.ctx, b, p.ID); return err },
		"alerts":       func() error { _, err := f.svc.ListAlerts(f.ctx, b, f.board, true); return err },
		"get settings": func() error { _, err := f.svc.GetBoardSettings(f.ctx, b, f.board); return err },
		"set settings": func() error { _, err := f.svc.SetBoardSettings(f.ctx, b, f.board, BoardSettings{}); return err },
	}
	for name, call := range checks {
		if err := call(); !errors.Is(err, ErrNotFound) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// B's own metric cannot take A's source.
	other, err := f.svc.CreateBoard(f.ctx, b, "Mine", "")
	if err != nil {
		t.Fatal(err)
	}
	mine, err := f.svc.CreateMetric(f.ctx, b, other.ID, MetricInput{Name: "Mine", Period: "day"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.SetPoint(f.ctx, b, mine.ID, f.s1, day(2026, 11, 1), "1"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("B types into A's source: %v", err)
	}
	if _, err := f.svc.CreateMetric(f.ctx, b, other.ID, MetricInput{Name: "Pref", Period: "day", ConflictRule: "prefer_source", PreferredSourceID: f.s1}, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("B prefers A's source: %v", err)
	}
	// A's value and metric are untouched.
	list, _, err := f.svc.ListPoints(f.ctx, f.a, PointFilter{BoardID: f.board})
	if err != nil || len(list) != 1 || list[0].Value != "5" {
		t.Fatalf("A's values: %+v %v", list, err)
	}
}
