package metrics

import (
	"errors"
	"testing"
	"time"
)

// Every number below is made up.

func TestSourcesPauseAndRemove(t *testing.T) {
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
	chats, err := f.svc.ListSourceChats(f.ctx, f.a)
	if err != nil || len(chats) != 1 || chats[0].ChatID != reportChat || chats[0].BoardName != "Sales" || chats[0].Paused {
		t.Fatalf("source chats: %+v %v", chats, err)
	}
	if other, err := f.svc.ListSourceChats(f.ctx, f.b); err != nil || len(other) != 0 {
		t.Fatalf("another member's source chats: %+v %v", other, err)
	}
	paused, err := f.svc.SetSourcePaused(f.ctx, f.a, src.ID, true)
	if err != nil || !paused.Paused {
		t.Fatalf("pause: %+v %v", paused, err)
	}
	// A paused source reads nothing.
	f.pass()
	if n := f.count(`SELECT count(*) FROM metrics.raw_items`); n != 0 {
		t.Fatalf("a paused source read %d items", n)
	}
	if _, err := f.svc.SetSourcePaused(f.ctx, f.a, src.ID, false); err != nil {
		t.Fatal(err)
	}
	f.pass()
	counts, err := f.svc.SourceCounts(f.ctx, f.a, board.ID)
	if err != nil || counts[src.ID].Templates != 0 {
		t.Fatalf("counts: %+v %v", counts, err)
	}
	if n := f.count(`SELECT count(*) FROM metrics.raw_items`); n != 1 {
		t.Fatalf("a resumed source read %d items", n)
	}
	if _, err := f.svc.SetSourcePaused(f.ctx, f.b, src.ID, true); !errors.Is(err, ErrNotFound) {
		t.Fatalf("B pauses A's source: %v", err)
	}
	if err := f.svc.DeleteSource(f.ctx, f.b, src.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("B removes A's source: %v", err)
	}
	if _, err := f.svc.SourceCounts(f.ctx, f.b, board.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("B counts A's sources: %v", err)
	}
	if err := f.svc.DeleteSource(f.ctx, f.a, src.ID); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT count(*) FROM metrics.raw_items`) + f.count(`SELECT count(*) FROM metrics.sources`); n != 0 {
		t.Fatalf("%d rows left after removing the source", n)
	}
	// The message itself stays.
	if n := f.count(`SELECT count(*) FROM messages WHERE chat_id = $1`, reportChat); n != 1 {
		t.Fatalf("messages after removing the source: %d", n)
	}
}

func TestSeriesReorderAndSettings(t *testing.T) {
	f := newValuesFixture(t)
	t0 := time.Now().Add(-time.Hour)
	daily := f.metric(MetricInput{Name: "Orders", Period: "day"})
	for i, v := range []string{"3", "4"} {
		f.put(daily.ID, f.s1, day(2026, 11, 1+i), v, t0)
		f.put(daily.ID, f.s1, day(2026, 10, 1+i), v+"0", t0)
	}
	series, err := f.svc.GetSeries(f.ctx, f.a, daily.ID, "month", midNov)
	if err != nil || series.Period != "month" || len(series.Current) != 2 || len(series.Previous) != 2 ||
		series.Current[1].Value != "4" || series.Previous[0].Value != "30" || !series.PreviousStart.Equal(day(2026, 10, 1)) {
		t.Fatalf("series: %+v %v", series, err)
	}
	if _, err := f.svc.GetSeries(f.ctx, f.b, daily.ID, "month", midNov); !errors.Is(err, ErrNotFound) {
		t.Fatalf("B reads A's series: %v", err)
	}

	second := f.metric(MetricInput{Name: "Signups", Period: "month", Pinned: true})
	third := f.metric(MetricInput{Name: "Churn", Period: "month", Pinned: true})
	list, err := f.svc.ReorderMetrics(f.ctx, f.a, f.board, []int64{third.ID, second.ID})
	if err != nil || len(list) != 3 || list[0].ID != third.ID || list[1].ID != second.ID || list[2].ID != daily.ID {
		t.Fatalf("reorder: %+v %v", list, err)
	}
	if _, err := f.svc.ReorderMetrics(f.ctx, f.b, f.board, []int64{second.ID}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("B reorders A's metrics: %v", err)
	}

	set, err := f.svc.GetBoardSettings(f.ctx, f.a, f.board)
	if err != nil || !set.AlertPush || !set.SilenceAlerts || !set.AnalysisWeekly || !set.AnalysisMonthly || !set.AnalysisToChat || set.Paused {
		t.Fatalf("default settings: %+v %v", set, err)
	}
	set, err = f.svc.SetBoardSettings(f.ctx, f.a, f.board, BoardSettings{AlertPush: true, AnalysisMonthly: true, Paused: true})
	if err != nil || set.SilenceAlerts || set.AnalysisWeekly || !set.AnalysisMonthly || !set.Paused {
		t.Fatalf("set settings: %+v %v", set, err)
	}
	requested, err := f.svc.RequestAnalysis(f.ctx, f.a, f.board)
	if err != nil || requested.AnalysisRequestedAt == nil || !requested.Paused {
		t.Fatalf("request analysis: %+v %v", requested, err)
	}
	if _, err := f.svc.RequestAnalysis(f.ctx, f.b, f.board); !errors.Is(err, ErrNotFound) {
		t.Fatalf("B asks for A's analysis: %v", err)
	}
}

func TestSilenceAlertsOff(t *testing.T) {
	f := newValuesFixture(t)
	now := time.Date(2026, 12, 3, 12, 0, 0, 0, saigon)
	f.svc.now = func() time.Time { return now }
	for i := range 4 {
		f.item(f.s1, "s1:"+string(rune('a'+i)), now.Add(-time.Duration(9-i)*time.Hour), "read")
	}
	if _, err := f.svc.SetBoardSettings(f.ctx, f.a, f.board, BoardSettings{AlertPush: true}); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.CheckAlerts(f.ctx, f.board); err != nil {
		t.Fatal(err)
	}
	if got := f.openAlerts(); got[AlertSilence] != 0 {
		t.Fatalf("silence alert while turned off: %v", got)
	}
}

func TestAnalysesAndSuggestions(t *testing.T) {
	f := newValuesFixture(t)
	var analysis, suggestion int64
	if err := f.st.Pool().QueryRow(f.ctx, `
		INSERT INTO metrics.analyses (board_id, kind, period_start, sources_used) VALUES ($1, 'month', '2026-11-01', ARRAY[$2::bigint]) RETURNING id`,
		f.board, f.s1).Scan(&analysis); err != nil {
		t.Fatal(err)
	}
	if err := f.st.Pool().QueryRow(f.ctx, `INSERT INTO metrics.suggestions (analysis_id, text) VALUES ($1, 'Look at the weaker week') RETURNING id`,
		analysis).Scan(&suggestion); err != nil {
		t.Fatal(err)
	}
	list, err := f.svc.ListAnalyses(f.ctx, f.a, f.board, "")
	if err != nil || len(list) != 1 || len(list[0].Suggestions) != 1 || list[0].Suggestions[0].Status != "new" ||
		!list[0].PeriodStart.Equal(day(2026, 11, 1)) {
		t.Fatalf("analyses: %+v %v", list, err)
	}
	if weeks, err := f.svc.ListAnalyses(f.ctx, f.a, f.board, "week"); err != nil || len(weeks) != 0 {
		t.Fatalf("weekly analyses: %+v %v", weeks, err)
	}
	sg, err := f.svc.SetSuggestionStatus(f.ctx, f.a, suggestion, "watching")
	if err != nil || sg.Status != "watching" {
		t.Fatalf("watch: %+v %v", sg, err)
	}
	if _, err := f.svc.SetSuggestionStatus(f.ctx, f.a, suggestion, "maybe"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("unknown status: %v", err)
	}
	if _, err := f.svc.SetSuggestionStatus(f.ctx, f.b, suggestion, "dismissed"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("B dismisses A's suggestion: %v", err)
	}
	if _, err := f.svc.ListAnalyses(f.ctx, f.b, f.board, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("B lists A's analyses: %v", err)
	}
}

func TestManualOnlyFilter(t *testing.T) {
	f := newValuesFixture(t)
	m := f.metric(MetricInput{Name: "Revenue", Period: "month"})
	f.put(m.ID, f.s1, day(2026, 10, 1), "1", time.Now())
	if _, err := f.svc.SetPoint(f.ctx, f.a, m.ID, f.s1, day(2026, 11, 1), "2"); err != nil {
		t.Fatal(err)
	}
	list, _, err := f.svc.ListPoints(f.ctx, f.a, PointFilter{BoardID: f.board, ManualOnly: true})
	if err != nil || len(list) != 1 || list[0].Value != "2" {
		t.Fatalf("manual only: %+v %v", list, err)
	}
}
