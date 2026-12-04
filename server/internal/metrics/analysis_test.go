package metrics

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"strconv"
	"strings"
	"testing"
	"time"

	"app.local/server/internal/metrics/reader"
)

// Every number below is made up.

const secretReport = "📊 KPI THÁNG 11/2026\n• Doanh thu: 806,5 tr\nGhi chú nội bộ: hợp đồng mã HD-SECRET-7731 chưa ký"

type fakeDocs struct {
	calls []string
	docID string
}

func (d *fakeDocs) SaveMetricsAnalysis(_ context.Context, _ int64, collection, title, _, docID string) (string, error) {
	d.calls = append(d.calls, collection+"|"+title+"|"+docID)
	return d.docID, nil
}

type fakeChat struct{ texts []string }

func (c *fakeChat) NotifyMetricsAnalysis(_ context.Context, _ int64, text string) error {
	c.texts = append(c.texts, text)
	return nil
}

// The read-only tools answer numbers and names: never a message's text, a
// chat id or a seq, whatever the sources read.
func TestAnalysisToolsHoldNoContent(t *testing.T) {
	f := newSourceFixture(t)
	f.post(1, f.bot, f.base, secretReport)
	board, err := f.svc.CreateBoard(f.ctx, f.a, "Bảng thử", "")
	if err != nil {
		t.Fatal(err)
	}
	src, err := f.svc.CreateChatSource(f.ctx, f.a, NewChatSource{BoardID: board.ID, Name: "Bot báo số", ChatID: reportChat}, "")
	if err != nil {
		t.Fatal(err)
	}
	tpl, err := f.svc.CreateTemplate(f.ctx, f.a, src.ID, 1, []reader.Mark{mark(t, "revenue", secretReport, "806,5")}, "")
	if err != nil {
		t.Fatal(err)
	}
	m, err := f.svc.CreateMetric(f.ctx, f.a, board.ID, MetricInput{Name: "Doanh thu", Unit: "tr", Period: "month"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.SetBinding(f.ctx, f.a, m.ID, Binding{SourceID: src.ID, TemplateID: tpl.ID, FieldKey: "revenue"}); err != nil {
		t.Fatal(err)
	}
	f.pass()
	manual, err := f.svc.CreateSource(f.ctx, f.a, NewSource{BoardID: board.ID, Name: "Gõ tay", Kind: "manual"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.AddNote(f.ctx, f.a, manual.ID, m.ID, day(2026, 11, 20), "Khuyến mãi cuối tháng"); err != nil {
		t.Fatal(err)
	}

	boards, err := f.svc.ToolBoards(f.ctx, f.a)
	if err != nil || len(boards) != 1 || len(boards[0].Sources) != 2 || boards[0].Metrics[0].Name != "Doanh thu" {
		t.Fatalf("boards %+v %v", boards, err)
	}
	series, err := f.svc.ToolSeriesOf(f.ctx, f.a, board.ID, 0, day(2026, 10, 1), day(2026, 11, 30))
	if err != nil {
		t.Fatal(err)
	}
	if len(series.Series) != 1 || len(series.Series[0].Points) != 1 || series.Series[0].Points[0].Value != "806.5" ||
		series.Series[0].Points[0].PeriodStart != "2026-11-01" || len(series.Notes) != 1 || series.Notes[0].Metric != "Doanh thu" {
		t.Fatalf("series %+v", series)
	}
	alerts, err := f.svc.ToolAlerts(f.ctx, f.a, board.ID)
	if err != nil {
		t.Fatal(err)
	}
	suggestions, err := f.svc.ToolSuggestions(f.ctx, f.a, board.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal([]any{boards, series, alerts, suggestions})
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	for _, leak := range []string{"HD-SECRET", "Ghi chú nội bộ", "KPI THÁNG", "chat_id", "seq", strconv.FormatInt(reportChat, 10)} {
		if strings.Contains(text, leak) {
			t.Errorf("the tools hold %q: %s", leak, text)
		}
	}

	// Another account's board is not found; an account the boards are not open to is refused.
	if _, err := f.svc.ToolSeriesOf(f.ctx, f.b, board.ID, 0, day(2026, 10, 1), day(2026, 11, 30)); !errors.Is(err, ErrNotFound) {
		t.Fatalf("their series: %v", err)
	}
	if _, err := f.svc.ToolAlerts(f.ctx, f.b, board.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("their alerts: %v", err)
	}
	if _, err := f.svc.ToolSuggestions(f.ctx, f.b, board.ID, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("their suggestions: %v", err)
	}
	if list, err := f.svc.ToolBoards(f.ctx, f.b); err != nil || len(list) != 0 {
		t.Fatalf("their boards: %+v %v", list, err)
	}
	if _, err := f.svc.ToolBoards(f.ctx, f.c); !errors.Is(err, ErrDisabled) {
		t.Fatalf("not allowed: %v", err)
	}
	if _, err := f.svc.ToolSeriesOf(f.ctx, f.a, board.ID, 0, day(2025, 1, 1), day(2026, 11, 30)); !errors.Is(err, ErrInvalid) {
		t.Fatalf("too long a range: %v", err)
	}
}

func TestPostAnalysis(t *testing.T) {
	f := newFixture(t)
	now := time.Date(2026, 12, 2, 9, 0, 0, 0, saigon)
	f.svc.now = func() time.Time { return now }
	docs, chat := &fakeDocs{docID: "6f1f2c1e-3b6a-4c55-9a1e-2d3f4a5b6c7d"}, &fakeChat{}
	f.svc.SetAnalysisOutputs(docs, chat, slog.New(slog.NewTextHandler(io.Discard, nil)))
	board, err := f.svc.CreateBoard(f.ctx, f.a, "Bảng thử", "")
	if err != nil {
		t.Fatal(err)
	}
	var source int64
	if err := f.st.Pool().QueryRow(f.ctx, `INSERT INTO metrics.sources (board_id, kind, name) VALUES ($1, 'manual', 'Gõ tay') RETURNING id`, board.ID).Scan(&source); err != nil {
		t.Fatal(err)
	}
	week := day(2026, 11, 23)
	in := AnalysisInput{
		BoardID: board.ID, Kind: "week", PeriodStart: week, Markdown: "## Tuần\nDoanh thu tăng 8,5%.",
		Suggestions: []string{"Theo dõi đơn hủy", "theo dõi đơn hủy!", "Tăng ngân sách quảng cáo"}, SourcesUsed: []int64{source, 99999},
	}
	got, err := f.svc.PostAnalysis(f.ctx, f.a, in)
	if err != nil || !got.Stored || got.KBDocumentID != docs.docID {
		t.Fatalf("first: %+v %v", got, err)
	}
	if len(docs.calls) != 1 || docs.calls[0] != "Bảng thử|Bảng thử · Tuần 23/11–29/11/2026|" {
		t.Fatalf("docs %v", docs.calls)
	}
	if len(chat.texts) != 1 || !strings.Contains(chat.texts[0], "Doanh thu tăng 8,5%") || !strings.Contains(chat.texts[0], "Knowledge") {
		t.Fatalf("chat %q", chat.texts)
	}
	list, err := f.svc.ListAnalyses(f.ctx, f.a, board.ID, "")
	if err != nil || len(list) != 1 || len(list[0].Suggestions) != 2 || len(list[0].SourcesUsed) != 1 || list[0].SourcesUsed[0] != source {
		t.Fatalf("stored %+v %v", list, err)
	}

	// The same board, kind and period again: kept as it was.
	again, err := f.svc.PostAnalysis(f.ctx, f.a, in)
	if err != nil || again.Stored || again.ID != got.ID || len(chat.texts) != 1 {
		t.Fatalf("dedupe: %+v %v", again, err)
	}

	// The owner dismisses one, then asks for an analysis now: the stored one is replaced, the dismissed one never comes back.
	dismissed := list[0].Suggestions[1]
	if _, err := f.svc.SetSuggestionStatus(f.ctx, f.a, dismissed.ID, "dismissed"); err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Hour)
	if _, err := f.svc.RequestAnalysis(f.ctx, f.a, board.ID); err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Minute)
	in.Markdown, in.NeedsReview = "## Tuần\nDoanh thu tăng 9,25%.", true
	in.Suggestions = []string{"TĂNG ngân sách quảng cáo.", "Gọi lại khách cũ"}
	replaced, err := f.svc.PostAnalysis(f.ctx, f.a, in)
	if err != nil || !replaced.Stored || replaced.ID != got.ID {
		t.Fatalf("replaced: %+v %v", replaced, err)
	}
	if docs.calls[1] != "Bảng thử|Bảng thử · Tuần 23/11–29/11/2026|"+docs.docID {
		t.Fatalf("the document is written again: %v", docs.calls)
	}
	list, _ = f.svc.ListAnalyses(f.ctx, f.a, board.ID, "")
	var texts []string
	for _, g := range list[0].Suggestions {
		texts = append(texts, g.Status+":"+g.Text)
	}
	if !list[0].NeedsReview || strings.Join(texts, ",") != "dismissed:Tăng ngân sách quảng cáo,new:Gọi lại khách cũ" {
		t.Fatalf("after the replace: %v %v", list[0].NeedsReview, texts)
	}
	if len(chat.texts) != 2 || !strings.Contains(chat.texts[1], "Cần xem") {
		t.Fatalf("chat %q", chat.texts)
	}
	// Answered: the next post of that period is dropped again.
	if again, err := f.svc.PostAnalysis(f.ctx, f.a, in); err != nil || again.Stored {
		t.Fatalf("after the request was answered: %+v %v", again, err)
	}

	// The jobs: the newest week, when it was written; a paused board is left out.
	jobs, err := f.svc.AnalysisJobs(f.ctx, f.a)
	if err != nil || len(jobs) != 1 || jobs[0].LastWeek == nil || !jobs[0].LastWeek.Equal(week) || jobs[0].LastMonth != nil ||
		jobs[0].RequestedAt == nil || jobs[0].LastWrittenAt == nil || !jobs[0].Weekly {
		t.Fatalf("jobs %+v %v", jobs, err)
	}

	// The board's setting off: no message.
	set, err := f.svc.GetBoardSettings(f.ctx, f.a, board.ID)
	if err != nil {
		t.Fatal(err)
	}
	set.AnalysisToChat = false
	if _, err := f.svc.SetBoardSettings(f.ctx, f.a, board.ID, set); err != nil {
		t.Fatal(err)
	}
	month := in
	month.Kind, month.PeriodStart = "month", day(2026, 11, 1)
	if got, err := f.svc.PostAnalysis(f.ctx, f.a, month); err != nil || !got.Stored || len(chat.texts) != 2 {
		t.Fatalf("month: %+v %v %d", got, err, len(chat.texts))
	}

	// Refusals.
	for name, bad := range map[string]AnalysisInput{
		"not a monday":     {BoardID: board.ID, Kind: "week", PeriodStart: day(2026, 11, 24), Markdown: "x"},
		"not begun":        {BoardID: board.ID, Kind: "week", PeriodStart: day(2026, 12, 7), Markdown: "x"},
		"not a 1st":        {BoardID: board.ID, Kind: "month", PeriodStart: day(2026, 11, 2), Markdown: "x"},
		"no text":          {BoardID: board.ID, Kind: "week", PeriodStart: week, Markdown: " "},
		"too long":         {BoardID: board.ID, Kind: "week", PeriodStart: week, Markdown: strings.Repeat("a", MaxAnalysisBytes+1)},
		"many suggestions": {BoardID: board.ID, Kind: "week", PeriodStart: week, Markdown: "x", Suggestions: make([]string, MaxAnalysisSuggestions+1)},
		"unknown kind":     {BoardID: board.ID, Kind: "day", PeriodStart: week, Markdown: "x"},
	} {
		if _, err := f.svc.PostAnalysis(f.ctx, f.a, bad); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// Another account's board; an account the boards are not open to.
	if _, err := f.svc.PostAnalysis(f.ctx, f.b, in); !errors.Is(err, ErrNotFound) {
		t.Fatalf("their board: %v", err)
	}
	if _, err := f.svc.PostAnalysis(f.ctx, f.c, in); !errors.Is(err, ErrDisabled) {
		t.Fatalf("not allowed: %v", err)
	}
	if _, err := f.svc.AnalysisJobs(f.ctx, f.c); !errors.Is(err, ErrDisabled) {
		t.Fatalf("jobs not allowed: %v", err)
	}
	if _, err := f.svc.SetBoardSettings(f.ctx, f.a, board.ID, BoardSettings{Paused: true}); err != nil {
		t.Fatal(err)
	}
	if jobs, err := f.svc.AnalysisJobs(f.ctx, f.a); err != nil || len(jobs) != 0 {
		t.Fatalf("paused: %+v %v", jobs, err)
	}
}
