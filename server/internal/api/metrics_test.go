package api_test

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/gen/app/v1/appv1connect"
	"app.local/server/internal/api"
	"app.local/server/internal/config"
	"app.local/server/internal/store"
	"connectrpc.com/connect"
)

func (e *env) metricsClient(t *testing.T, username string) appv1connect.MetricsServiceClient {
	t.Helper()
	m := e.member(t, username)
	return appv1connect.NewMetricsServiceClient(m.http, e.srv.URL+"/rpc", withOrigin(e.srv.URL))
}

// metricsDisabledEverywhere checks that every call but the status answers
// metrics_disabled and the status says off.
func metricsDisabledEverywhere(t *testing.T, c appv1connect.MetricsServiceClient, what string) {
	t.Helper()
	ctx := t.Context()
	status, err := c.GetMetricsStatus(ctx, connect.NewRequest(&appv1.GetMetricsStatusRequest{}))
	if err != nil || status.Msg.GetEnabled() {
		t.Fatalf("%s: status %v %v", what, status, err)
	}
	_, err = c.ListMetricBoards(ctx, connect.NewRequest(&appv1.ListMetricBoardsRequest{}))
	kbFails(t, err, connect.CodeFailedPrecondition, "metrics_disabled", what+": list")
	_, err = c.CreateMetricBoard(ctx, connect.NewRequest(&appv1.CreateMetricBoardRequest{Name: "Revenue"}))
	kbFails(t, err, connect.CodeFailedPrecondition, "metrics_disabled", what+": create")
	_, err = c.RenameMetricBoard(ctx, connect.NewRequest(&appv1.RenameMetricBoardRequest{BoardId: 1, Name: "x"}))
	kbFails(t, err, connect.CodeFailedPrecondition, "metrics_disabled", what+": rename")
	_, err = c.DeleteMetricBoard(ctx, connect.NewRequest(&appv1.DeleteMetricBoardRequest{BoardId: 1}))
	kbFails(t, err, connect.CodeFailedPrecondition, "metrics_disabled", what+": delete")
	_, err = c.CreateMetricSource(ctx, connect.NewRequest(&appv1.CreateMetricSourceRequest{BoardId: 1, Name: "x",
		Config: &appv1.CreateMetricSourceRequest_Chat{Chat: &appv1.MetricChatSource{ChatId: 1}}}))
	kbFails(t, err, connect.CodeFailedPrecondition, "metrics_disabled", what+": create source")
	_, err = c.ListMetricRawItems(ctx, connect.NewRequest(&appv1.ListMetricRawItemsRequest{SourceId: 1}))
	kbFails(t, err, connect.CodeFailedPrecondition, "metrics_disabled", what+": raw items")
	_, err = c.PreviewMetricTemplate(ctx, connect.NewRequest(&appv1.PreviewMetricTemplateRequest{SourceId: 1, Seq: 1, TemplateId: 1}))
	kbFails(t, err, connect.CodeFailedPrecondition, "metrics_disabled", what+": preview")
	_, err = c.GetMetricOverview(ctx, connect.NewRequest(&appv1.GetMetricOverviewRequest{BoardId: 1, View: appv1.MetricPeriod_METRIC_PERIOD_MONTH}))
	kbFails(t, err, connect.CodeFailedPrecondition, "metrics_disabled", what+": overview")
	_, err = c.SetMetricPoint(ctx, connect.NewRequest(&appv1.SetMetricPointRequest{MetricId: 1, SourceId: 1, Date: "2026-11-01", Value: "1"}))
	kbFails(t, err, connect.CodeFailedPrecondition, "metrics_disabled", what+": set point")
	_, err = c.GetMetricWebhook(ctx, connect.NewRequest(&appv1.GetMetricWebhookRequest{SourceId: 1}))
	kbFails(t, err, connect.CodeFailedPrecondition, "metrics_disabled", what+": webhook")
	_, err = c.AddMetricFileVersion(ctx, connect.NewRequest(&appv1.AddMetricFileVersionRequest{SourceId: 1, FileId: "x"}))
	kbFails(t, err, connect.CodeFailedPrecondition, "metrics_disabled", what+": file version")
	_, err = c.AddMetricNote(ctx, connect.NewRequest(&appv1.AddMetricNoteRequest{SourceId: 1, Date: "2026-11-01", Text: "x"}))
	kbFails(t, err, connect.CodeFailedPrecondition, "metrics_disabled", what+": note")
}

func TestMetricsDisabled(t *testing.T) {
	e := newEnv(t)
	metricsDisabledEverywhere(t, e.metricsClient(t, "metricsoff"), "feature off")
}

func TestMetricsOwnersOnly(t *testing.T) {
	var owner int64
	e := newEnvWith(t, func(st *store.Store) {
		u, err := st.UpsertIdPUser(context.Background(), tenantID, store.IdPProfile{Sub: "acc_metricsowner", PreferredUsername: "metricsowner", Name: "Owner"})
		if err != nil {
			t.Fatal(err)
		}
		owner = u.ID
	}, func(c *config.Config, _ *api.Options) {
		c.MetricsEnabled = true
		c.MetricsOwnerIDs = []int64{owner}
	})
	ctx := t.Context()
	own := e.metricsClient(t, "metricsowner")
	metricsDisabledEverywhere(t, e.metricsClient(t, "metricsguest"), "not an owner")

	status, err := own.GetMetricsStatus(ctx, connect.NewRequest(&appv1.GetMetricsStatusRequest{}))
	if err != nil || !status.Msg.GetEnabled() {
		t.Fatalf("owner status: %v %v", status, err)
	}
	created, err := own.CreateMetricBoard(ctx, connect.NewRequest(&appv1.CreateMetricBoardRequest{Name: " Revenue ", OpId: "op-1"}))
	if err != nil || created.Msg.GetBoard().GetName() != "Revenue" || created.Msg.GetBoard().GetCreatedAt() <= 0 {
		t.Fatalf("create: %v %v", created, err)
	}
	id := created.Msg.GetBoard().GetId()
	again, err := own.CreateMetricBoard(ctx, connect.NewRequest(&appv1.CreateMetricBoardRequest{Name: " Revenue ", OpId: "op-1"}))
	if err != nil || again.Msg.GetBoard().GetId() != id {
		t.Fatalf("create again: %v %v", again, err)
	}
	_, err = own.CreateMetricBoard(ctx, connect.NewRequest(&appv1.CreateMetricBoardRequest{Name: "Costs", OpId: "op-1"}))
	kbFails(t, err, connect.CodeInvalidArgument, "metrics_op_reused", "op reused")
	_, err = own.CreateMetricBoard(ctx, connect.NewRequest(&appv1.CreateMetricBoardRequest{Name: "  "}))
	kbFails(t, err, connect.CodeInvalidArgument, "metrics_invalid", "empty name")

	renamed, err := own.RenameMetricBoard(ctx, connect.NewRequest(&appv1.RenameMetricBoardRequest{BoardId: id, Name: "Weekly revenue"}))
	if err != nil || renamed.Msg.GetBoard().GetName() != "Weekly revenue" {
		t.Fatalf("rename: %v %v", renamed, err)
	}
	list, err := own.ListMetricBoards(ctx, connect.NewRequest(&appv1.ListMetricBoardsRequest{}))
	if err != nil || len(list.Msg.GetBoards()) != 1 || list.Msg.GetBoards()[0].GetId() != id {
		t.Fatalf("list: %v %v", list, err)
	}
	_, err = own.RenameMetricBoard(ctx, connect.NewRequest(&appv1.RenameMetricBoardRequest{BoardId: id + 1000, Name: "x"}))
	kbFails(t, err, connect.CodeNotFound, "metrics_not_found", "rename a missing board")
	if _, err := own.DeleteMetricBoard(ctx, connect.NewRequest(&appv1.DeleteMetricBoardRequest{BoardId: id})); err != nil {
		t.Fatal(err)
	}
	_, err = own.DeleteMetricBoard(ctx, connect.NewRequest(&appv1.DeleteMetricBoardRequest{BoardId: id}))
	kbFails(t, err, connect.CodeNotFound, "metrics_not_found", "delete again")
}

// Two members of one group load its history: only the owner of the source
// reading it sees how a message was read.
func TestMetricReadChipOwnerOnly(t *testing.T) {
	var owner, other int64
	e := newEnvWith(t, func(st *store.Store) {
		for _, u := range []struct {
			name string
			id   *int64
		}{{"chipowner", &owner}, {"chipother", &other}} {
			row, err := st.UpsertIdPUser(context.Background(), tenantID, store.IdPProfile{Sub: "acc_" + u.name, PreferredUsername: u.name, Name: u.name})
			if err != nil {
				t.Fatal(err)
			}
			*u.id = row.ID
		}
	}, func(c *config.Config, _ *api.Options) {
		c.MetricsEnabled = true
		c.MetricsOwnerIDs = []int64{owner, other}
	})
	ctx := t.Context()
	a, b := e.member(t, "chipowner"), e.member(t, "chipother")
	for _, pair := range []struct {
		from *chatClients
		to   string
	}{{a, "chipother"}, {b, "chipowner"}} {
		if _, err := pair.from.users.AddContact(ctx, connect.NewRequest(&appv1.AddContactRequest{Target: &appv1.AddContactRequest_Username{Username: pair.to}})); err != nil {
			t.Fatal(err)
		}
	}
	group, err := a.chats.CreateGroup(ctx, connect.NewRequest(&appv1.CreateGroupRequest{Title: "Reports", UserIds: []int64{b.userID}}))
	if err != nil {
		t.Fatal(err)
	}
	chatID := group.Msg.GetChat().GetId()
	sent, err := a.messages.SendMessage(ctx, connect.NewRequest(&appv1.SendMessageRequest{ChatId: chatID, Text: "Doanh thu: 12 tr", RandomId: 77}))
	if err != nil {
		t.Fatal(err)
	}
	seq := sent.Msg.GetMessage().GetSeq()
	// A board of the owner whose source read that message into one value.
	if _, err := e.store.Pool().Exec(ctx, `
		WITH b AS (INSERT INTO metrics.boards (owner_id, name) VALUES ($1, 'Sales') RETURNING id),
		s AS (INSERT INTO metrics.sources (board_id, kind, name, chat_id) SELECT id, 'chat', 'Reports', $2::bigint FROM b RETURNING id, board_id),
		m AS (INSERT INTO metrics.metrics (board_id, name, period) SELECT board_id, 'Revenue', 'month' FROM s RETURNING id),
		r AS (INSERT INTO metrics.raw_items (source_id, external_ref, digest, status, chat_id, seq)
			SELECT id, $2::bigint::text || ':' || $3::bigint::text, decode(repeat('00', 32), 'hex'), 'read', $2::bigint, $3::bigint FROM s RETURNING id, source_id)
		INSERT INTO metrics.points (metric_id, source_id, raw_item_id, period_start, value)
		SELECT m.id, r.source_id, r.id, now(), 12 FROM m, r`, owner, chatID, seq); err != nil {
		t.Fatal(err)
	}
	chipOf := func(c *chatClients) *appv1.MetricRead {
		t.Helper()
		h, err := c.messages.GetHistory(ctx, connect.NewRequest(&appv1.GetHistoryRequest{ChatId: chatID, Limit: 10}))
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range h.Msg.GetMessages() {
			if m.GetSeq() == seq {
				return m.GetMetricRead()
			}
		}
		t.Fatal("message not in the history")
		return nil
	}
	if r := chipOf(a); r.GetStatus() != appv1.MetricReadStatus_METRIC_READ_STATUS_READ || r.GetPoints() != 1 {
		t.Fatalf("owner's chip: %v", r)
	}
	if r := chipOf(b); r != nil {
		t.Fatalf("another member sees a chip: %v", r)
	}
}

// Every catalogue, value and alert call of another account on the owner's
// board answers metrics_not_found, never "exists but not yours".
func TestMetricCatalogRPCOwnerScope(t *testing.T) {
	var owner, other int64
	e := newEnvWith(t, func(st *store.Store) {
		for _, u := range []struct {
			name string
			id   *int64
		}{{"catowner", &owner}, {"catother", &other}} {
			row, err := st.UpsertIdPUser(context.Background(), tenantID, store.IdPProfile{Sub: "acc_" + u.name, PreferredUsername: u.name, Name: u.name})
			if err != nil {
				t.Fatal(err)
			}
			*u.id = row.ID
		}
	}, func(c *config.Config, _ *api.Options) {
		c.MetricsEnabled = true
		c.MetricsOwnerIDs = []int64{owner, other}
	})
	ctx := t.Context()
	own, them := e.metricsClient(t, "catowner"), e.metricsClient(t, "catother")
	board, err := own.CreateMetricBoard(ctx, connect.NewRequest(&appv1.CreateMetricBoardRequest{Name: "Sales"}))
	if err != nil {
		t.Fatal(err)
	}
	boardID := board.Msg.GetBoard().GetId()
	var sourceID int64
	if err := e.store.Pool().QueryRow(ctx, `INSERT INTO metrics.sources (board_id, kind, name) VALUES ($1, 'manual', 'Typed') RETURNING id`, boardID).Scan(&sourceID); err != nil {
		t.Fatal(err)
	}
	created, err := own.CreateBoardMetric(ctx, connect.NewRequest(&appv1.CreateBoardMetricRequest{BoardId: boardID, Settings: &appv1.MetricSettings{
		Name: "Revenue", Unit: "tr", Period: appv1.MetricPeriod_METRIC_PERIOD_MONTH,
	}}))
	if err != nil {
		t.Fatal(err)
	}
	metricID := created.Msg.GetMetric().GetId()
	set, err := own.SetMetricPoint(ctx, connect.NewRequest(&appv1.SetMetricPointRequest{MetricId: metricID, SourceId: sourceID, Date: "2026-11-15", Value: "12.5"}))
	if err != nil || set.Msg.GetPoint().GetValue() != "12.5" || !set.Msg.GetPoint().GetManual() {
		t.Fatalf("set point: %v %v", set, err)
	}
	ov, err := own.GetMetricOverview(ctx, connect.NewRequest(&appv1.GetMetricOverviewRequest{BoardId: boardID, View: appv1.MetricPeriod_METRIC_PERIOD_MONTH, Date: "2026-11-02"}))
	if err != nil || len(ov.Msg.GetRows()) != 1 || ov.Msg.GetRows()[0].GetValue() != "12.5" || ov.Msg.GetRows()[0].GetPeriodStart() != "2026-11-01" {
		t.Fatalf("overview: %v %v", ov, err)
	}
	pointID := set.Msg.GetPoint().GetId()
	notFound := func(what string, err error) {
		t.Helper()
		kbFails(t, err, connect.CodeNotFound, "metrics_not_found", what)
	}
	_, err = them.ListBoardMetrics(ctx, connect.NewRequest(&appv1.ListBoardMetricsRequest{BoardId: boardID}))
	notFound("list metrics", err)
	_, err = them.CreateBoardMetric(ctx, connect.NewRequest(&appv1.CreateBoardMetricRequest{BoardId: boardID, Settings: &appv1.MetricSettings{
		Name: "X", Period: appv1.MetricPeriod_METRIC_PERIOD_DAY,
	}}))
	notFound("create metric", err)
	_, err = them.UpdateBoardMetric(ctx, connect.NewRequest(&appv1.UpdateBoardMetricRequest{MetricId: metricID, Settings: &appv1.MetricSettings{
		Name: "X", Unit: "tr", Period: appv1.MetricPeriod_METRIC_PERIOD_MONTH,
	}}))
	notFound("update metric", err)
	_, err = them.DeleteBoardMetric(ctx, connect.NewRequest(&appv1.DeleteBoardMetricRequest{MetricId: metricID}))
	notFound("delete metric", err)
	_, err = them.SetMetricBinding(ctx, connect.NewRequest(&appv1.SetMetricBindingRequest{MetricId: metricID,
		Binding: &appv1.MetricBinding{SourceId: sourceID, TemplateId: 1, FieldKey: "x"}}))
	notFound("bind", err)
	_, err = them.DeleteMetricBinding(ctx, connect.NewRequest(&appv1.DeleteMetricBindingRequest{MetricId: metricID, SourceId: sourceID}))
	notFound("unbind", err)
	_, err = them.GetMetricOverview(ctx, connect.NewRequest(&appv1.GetMetricOverviewRequest{BoardId: boardID, View: appv1.MetricPeriod_METRIC_PERIOD_MONTH}))
	notFound("overview", err)
	_, err = them.ListMetricPoints(ctx, connect.NewRequest(&appv1.ListMetricPointsRequest{BoardId: boardID}))
	notFound("list points", err)
	_, err = them.SetMetricPoint(ctx, connect.NewRequest(&appv1.SetMetricPointRequest{MetricId: metricID, SourceId: sourceID, Date: "2026-11-15", Value: "1"}))
	notFound("set point", err)
	_, err = them.ListMetricPointEdits(ctx, connect.NewRequest(&appv1.ListMetricPointEditsRequest{PointId: pointID}))
	notFound("point edits", err)
	_, err = them.ListMetricAlerts(ctx, connect.NewRequest(&appv1.ListMetricAlertsRequest{BoardId: boardID, IncludeClosed: true}))
	notFound("alerts", err)
	_, err = them.GetMetricBoardSettings(ctx, connect.NewRequest(&appv1.GetMetricBoardSettingsRequest{BoardId: boardID}))
	notFound("get settings", err)
	_, err = them.UpdateMetricBoardSettings(ctx, connect.NewRequest(&appv1.UpdateMetricBoardSettingsRequest{BoardId: boardID, Settings: &appv1.MetricBoardSettings{}}))
	notFound("update settings", err)

	// The owner's metric and value are untouched.
	points, err := own.ListMetricPoints(ctx, connect.NewRequest(&appv1.ListMetricPointsRequest{BoardId: boardID}))
	if err != nil || len(points.Msg.GetPoints()) != 1 || points.Msg.GetPoints()[0].GetValue() != "12.5" {
		t.Fatalf("owner's values: %v %v", points, err)
	}
	settings, err := own.GetMetricBoardSettings(ctx, connect.NewRequest(&appv1.GetMetricBoardSettingsRequest{BoardId: boardID}))
	if err != nil || !settings.Msg.GetSettings().GetAlertPush() {
		t.Fatalf("owner's settings: %v %v", settings, err)
	}
}

// A webhook source end to end: created over RPC, its URL served by the
// app under /hook/m/, a rotation stops the old URL at once; a manual
// source's notes are the owner's only.
func TestMetricWebhookAndNotesRPC(t *testing.T) {
	var owner, other int64
	e := newEnvWith(t, func(st *store.Store) {
		for _, u := range []struct {
			name string
			id   *int64
		}{{"hookowner", &owner}, {"hookother", &other}} {
			row, err := st.UpsertIdPUser(context.Background(), tenantID, store.IdPProfile{Sub: "acc_" + u.name, PreferredUsername: u.name, Name: u.name})
			if err != nil {
				t.Fatal(err)
			}
			*u.id = row.ID
		}
	}, func(c *config.Config, _ *api.Options) {
		c.MetricsEnabled = true
		c.MetricsOwnerIDs = []int64{owner, other}
	})
	ctx := t.Context()
	own, them := e.metricsClient(t, "hookowner"), e.metricsClient(t, "hookother")
	board, err := own.CreateMetricBoard(ctx, connect.NewRequest(&appv1.CreateMetricBoardRequest{Name: "Sales"}))
	if err != nil {
		t.Fatal(err)
	}
	boardID := board.Msg.GetBoard().GetId()
	created, err := own.CreateMetricSource(ctx, connect.NewRequest(&appv1.CreateMetricSourceRequest{BoardId: boardID, Name: "Shop",
		Config: &appv1.CreateMetricSourceRequest_Webhook{Webhook: &appv1.MetricWebhookSource{}}, SilenceDays: 2}))
	if err != nil {
		t.Fatal(err)
	}
	src, hookURL := created.Msg.GetSource(), created.Msg.GetWebhookUrl()
	if src.GetKind() != appv1.MetricSourceKind_METRIC_SOURCE_KIND_WEBHOOK || src.GetWebhook() == nil || src.GetSilenceDays() != 2 ||
		!strings.HasPrefix(hookURL, e.srv.URL+"/hook/m/") {
		t.Fatalf("created %v %q", src, hookURL)
	}
	if _, err := own.CreateMetricKeysTemplate(ctx, connect.NewRequest(&appv1.CreateMetricKeysTemplateRequest{SourceId: src.GetId(),
		Fields: []*appv1.MetricKeyField{{Key: "orders"}}})); err != nil {
		t.Fatal(err)
	}
	post := func(u string) int {
		t.Helper()
		resp, err := e.srv.Client().Post(u, "application/json", strings.NewReader(`{"orders": 23.5, "period": "2026-11-20"}`))
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		return resp.StatusCode
	}
	if code := post(hookURL); code != http.StatusOK {
		t.Fatalf("post: %d", code)
	}
	rotated, err := own.RotateMetricWebhook(ctx, connect.NewRequest(&appv1.RotateMetricWebhookRequest{SourceId: src.GetId()}))
	if err != nil {
		t.Fatal(err)
	}
	if code := post(hookURL); code != http.StatusNotFound {
		t.Fatalf("old url: %d", code)
	}
	if code := post(rotated.Msg.GetUrl()); code != http.StatusOK {
		t.Fatalf("new url: %d", code)
	}
	got, err := own.GetMetricWebhook(ctx, connect.NewRequest(&appv1.GetMetricWebhookRequest{SourceId: src.GetId()}))
	if err != nil || got.Msg.GetUrl() != rotated.Msg.GetUrl() || got.Msg.GetRotatedAt() == 0 {
		t.Fatalf("get webhook: %v %v", got, err)
	}
	_, err = them.GetMetricWebhook(ctx, connect.NewRequest(&appv1.GetMetricWebhookRequest{SourceId: src.GetId()}))
	kbFails(t, err, connect.CodeNotFound, "metrics_not_found", "their webhook")
	_, err = them.RotateMetricWebhook(ctx, connect.NewRequest(&appv1.RotateMetricWebhookRequest{SourceId: src.GetId()}))
	kbFails(t, err, connect.CodeNotFound, "metrics_not_found", "their rotation")

	manual, err := own.CreateMetricSource(ctx, connect.NewRequest(&appv1.CreateMetricSourceRequest{BoardId: boardID, Name: "Typed",
		Config: &appv1.CreateMetricSourceRequest_Manual{Manual: &appv1.MetricManualSource{}}}))
	if err != nil {
		t.Fatal(err)
	}
	note, err := own.AddMetricNote(ctx, connect.NewRequest(&appv1.AddMetricNoteRequest{SourceId: manual.Msg.GetSource().GetId(), Date: "2026-11-21", Text: "Stock ran out"}))
	if err != nil || note.Msg.GetNote().GetPeriodStart() != "2026-11-21" {
		t.Fatalf("note: %v %v", note, err)
	}
	_, err = them.AddMetricNote(ctx, connect.NewRequest(&appv1.AddMetricNoteRequest{SourceId: manual.Msg.GetSource().GetId(), Date: "2026-11-21", Text: "x"}))
	kbFails(t, err, connect.CodeNotFound, "metrics_not_found", "their note")
	_, err = them.DeleteMetricNote(ctx, connect.NewRequest(&appv1.DeleteMetricNoteRequest{NoteId: note.Msg.GetNote().GetId()}))
	kbFails(t, err, connect.CodeNotFound, "metrics_not_found", "their delete")
	_, err = them.ListMetricEntries(ctx, connect.NewRequest(&appv1.ListMetricEntriesRequest{BoardId: boardID}))
	kbFails(t, err, connect.CodeNotFound, "metrics_not_found", "their log")
	entries, err := own.ListMetricEntries(ctx, connect.NewRequest(&appv1.ListMetricEntriesRequest{BoardId: boardID}))
	if err != nil || len(entries.Msg.GetEntries()) != 1 || entries.Msg.GetEntries()[0].GetKind() != appv1.MetricEntryKind_METRIC_ENTRY_KIND_NOTE {
		t.Fatalf("entries: %v %v", entries, err)
	}
}

// The AI analysis end to end: the owner's machine reads its boards through
// the metrics_* MCP tools (numbers and names only), learns which boards it
// analyses, and posts an analysis once per period; another account reads
// and posts nothing of the owner's boards.
func TestMetricsAnalysisMachine(t *testing.T) {
	var owner, other int64
	e := newEnvWith(t, func(st *store.Store) {
		for _, u := range []struct {
			name string
			id   *int64
		}{{"anaowner", &owner}, {"anaother", &other}} {
			row, err := st.UpsertIdPUser(context.Background(), tenantID, store.IdPProfile{Sub: "acc_" + u.name, PreferredUsername: u.name, Name: u.name})
			if err != nil {
				t.Fatal(err)
			}
			*u.id = row.ID
		}
	}, func(c *config.Config, _ *api.Options) {
		c.MetricsEnabled = true
		c.MetricsOwnerIDs = []int64{owner, other}
	})
	ctx := t.Context()
	own := e.metricsClient(t, "anaowner")
	board := rpcOK(t, own.CreateMetricBoard, &appv1.CreateMetricBoardRequest{Name: "Bảng phân tích"}).GetBoard()
	manual := rpcOK(t, own.CreateMetricSource, &appv1.CreateMetricSourceRequest{BoardId: board.GetId(), Name: "Gõ tay",
		Config: &appv1.CreateMetricSourceRequest_Manual{Manual: &appv1.MetricManualSource{}}}).GetSource()
	metric := rpcOK(t, own.CreateBoardMetric, &appv1.CreateBoardMetricRequest{BoardId: board.GetId(), Settings: &appv1.MetricSettings{
		Name: "Đơn hàng", Period: appv1.MetricPeriod_METRIC_PERIOD_DAY,
	}}).GetMetric()
	rpcOK(t, own.SetMetricPoint, &appv1.SetMetricPointRequest{MetricId: metric.GetId(), SourceId: manual.GetId(), Date: "2026-11-24", Value: "37.5"})

	sub := func(name string) func(map[string]any) string {
		return func(c map[string]any) string { c["sub"] = "acc_" + name; return "" }
	}
	mine := e.mcpSession(t, e.mcpToken(t, "chat:read", sub("anaowner")))
	series, errText := callTool(t, mine, "metrics_series", map[string]any{"board_id": board.GetId(), "from": "2026-11-01", "to": "2026-11-30"})
	if errText != "" || !strings.Contains(fmt.Sprint(series), "37.5") || strings.Contains(fmt.Sprint(series), "chat_id") {
		t.Fatalf("series: %v %s", series, errText)
	}
	theirs := e.mcpSession(t, e.mcpToken(t, "chat:read", sub("anaother")))
	if _, errText := callTool(t, theirs, "metrics_series", map[string]any{"board_id": board.GetId(), "from": "2026-11-01", "to": "2026-11-30"}); !strings.Contains(errText, "metrics_not_found") {
		t.Fatalf("their series: %s", errText)
	}
	if boards, _ := callTool(t, theirs, "metrics_boards", map[string]any{}); strings.Contains(fmt.Sprint(boards), "Bảng phân tích") {
		t.Fatalf("their boards: %v", boards)
	}

	agent := appv1connect.NewMachineAgentServiceClient(e.srv.Client(), e.srv.URL+"/machine-api")
	_, secret := registerMachine(t, agent, e.mcpToken(t, "machines:write", sub("anaowner")), newX25519(t), "Mac")
	_, otherSecret := registerMachine(t, agent, e.mcpToken(t, "machines:write", sub("anaother")), newX25519(t), "PC")
	withSecret := func(secret string, msg any) {
		switch r := msg.(type) {
		case *connect.Request[appv1.ListMetricsAnalysisJobsRequest]:
			r.Header().Set("Authorization", "Bearer "+secret)
		case *connect.Request[appv1.PostMetricsAnalysisRequest]:
			r.Header().Set("Authorization", "Bearer "+secret)
		}
	}
	listReq := connect.NewRequest(&appv1.ListMetricsAnalysisJobsRequest{})
	withSecret(secret, listReq)
	jobs, err := agent.ListMetricsAnalysisJobs(ctx, listReq)
	if err != nil || !jobs.Msg.GetChosen() || len(jobs.Msg.GetBoards()) != 1 || jobs.Msg.GetBoards()[0].GetBoardId() != board.GetId() || !jobs.Msg.GetBoards()[0].GetWeekly() {
		t.Fatalf("jobs: %v %v", jobs, err)
	}
	post := func(secret string) (*connect.Response[appv1.PostMetricsAnalysisResponse], error) {
		req := connect.NewRequest(&appv1.PostMetricsAnalysisRequest{
			BoardId: board.GetId(), Kind: appv1.MetricAnalysisKind_METRIC_ANALYSIS_KIND_WEEK, PeriodStart: "2026-11-23",
			Markdown: "## Tuần\nĐơn hàng 37.5.", Suggestions: []string{"Giữ nhịp nhập số"}, SourcesUsed: []int64{manual.GetId()},
		})
		withSecret(secret, req)
		return agent.PostMetricsAnalysis(ctx, req)
	}
	first, err := post(secret)
	if err != nil || !first.Msg.GetStored() || first.Msg.GetAnalysisId() == 0 {
		t.Fatalf("post: %v %v", first, err)
	}
	if again, err := post(secret); err != nil || again.Msg.GetStored() {
		t.Fatalf("again: %v %v", again, err)
	}
	if _, err := post(otherSecret); connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("their machine: %v", err)
	}
	list := rpcOK(t, own.ListMetricAnalyses, &appv1.ListMetricAnalysesRequest{BoardId: board.GetId()})
	if len(list.GetAnalyses()) != 1 || list.GetAnalyses()[0].GetSuggestions()[0].GetText() != "Giữ nhịp nhập số" {
		t.Fatalf("analyses %v", list)
	}
}
