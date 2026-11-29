package chatmcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"app.local/server/internal/store"
	"connectrpc.com/connect"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const operatorID = 42

// victoriaStub answers like VictoriaMetrics and VictoriaLogs and records the
// requests it gets.
type victoriaStub struct {
	*httptest.Server
	mu       sync.Mutex
	requests []*http.Request
	// metrics answers a query (instant or range) with the data object.
	metrics func(r *http.Request) string
	// logs answers a LogsQL query with JSON lines.
	logs func(r *http.Request) string
}

func newVictoriaStub(t *testing.T) *victoriaStub {
	t.Helper()
	s := &victoriaStub{}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		s.requests = append(s.requests, r.Clone(context.Background()))
		s.mu.Unlock()
		switch {
		case r.Method != http.MethodGet:
			http.Error(w, "method", http.StatusMethodNotAllowed)
		case (r.URL.Path == "/api/v1/query" || r.URL.Path == "/api/v1/query_range") && s.metrics != nil:
			_, _ = fmt.Fprintf(w, `{"status":"success","data":%s}`, s.metrics(r))
		case r.URL.Path == "/select/logsql/query" && s.logs != nil:
			_, _ = fmt.Fprint(w, s.logs(r))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(s.Close)
	return s
}

func (s *victoriaStub) seen() []*http.Request {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]*http.Request(nil), s.requests...)
}

// infraToolset acts for user with Victoria at metricsURL and logsURL.
func infraToolset(t *testing.T, user int64, metricsURL, logsURL string) *toolset {
	t.Helper()
	v, err := newVictoria(metricsURL, logsURL)
	if err != nil {
		t.Fatal(err)
	}
	h := &Handler{cfg: Config{Operators: []int64{7, operatorID}}, victoria: v}
	return &toolset{h: h, c: caller{user: store.User{ID: user}, hasAccount: true}}
}

func wantCode(t *testing.T, err error, code connect.Code, text string) {
	t.Helper()
	var ce *connect.Error
	if !errors.As(err, &ce) || ce.Code() != code || !strings.Contains(ce.Message(), text) {
		t.Fatalf("err = %v, want %s containing %q", err, code, text)
	}
}

func asJSON(t *testing.T, v any) map[string]any {
	t.Helper()
	raw, err := encode(v)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// matrix is a range answer of n series of points values each.
func matrix(n, points int) string {
	var series []string
	for i := range n {
		var values []string
		for p := range points {
			values = append(values, fmt.Sprintf(`[%d,"%d"]`, 1700000000+p*60, p))
		}
		series = append(series, fmt.Sprintf(`{"metric":{"__name__":"up","instance":"i%d"},"values":[%s]}`, i, strings.Join(values, ",")))
	}
	return `{"resultType":"matrix","result":[` + strings.Join(series, ",") + `]}`
}

func TestInfraToolsAreReadOnlyChatReadTools(t *testing.T) {
	h := &Handler{toolScopes: map[string]string{}, schemas: mcp.NewSchemaCache()}
	for _, def := range allTools() {
		h.toolScopes[def.name] = def.scope
	}
	ct, st := mcp.NewInMemoryTransports()
	ctx := context.Background()
	ss, err := h.newServer(caller{}).Connect(ctx, st, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ss.Close() }()
	cs, err := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, ct, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cs.Close() }()
	list, err := cs.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]bool{}
	for _, tool := range list.Tools {
		switch tool.Name {
		case "infra_status", "query_metrics", "query_logs":
			if tool.Annotations == nil || !tool.Annotations.ReadOnlyHint {
				t.Fatalf("%s is not marked read-only", tool.Name)
			}
			if h.toolScopes[tool.Name] != ScopeChatRead {
				t.Fatalf("%s scope = %q", tool.Name, h.toolScopes[tool.Name])
			}
			found[tool.Name] = true
		}
	}
	if len(found) != 3 {
		t.Fatalf("infra tools listed: %v", found)
	}
}

func TestInfraToolsRefuseNonOperators(t *testing.T) {
	stub := newVictoriaStub(t)
	tools := infraToolset(t, 1, stub.URL, stub.URL)
	ctx := context.Background()
	_, err := tools.infraStatus(ctx)
	wantCode(t, err, connect.CodePermissionDenied, "operator_only")
	_, err = tools.queryMetrics(ctx, queryMetricsInput{Query: "up"})
	wantCode(t, err, connect.CodePermissionDenied, "operator_only")
	_, err = tools.queryLogs(ctx, queryLogsInput{Query: "level:error"})
	wantCode(t, err, connect.CodePermissionDenied, "operator_only")

	// An IdP account without a chat account is not an operator either.
	tools.c = caller{}
	_, err = tools.queryMetrics(ctx, queryMetricsInput{Query: "up"})
	wantCode(t, err, connect.CodeFailedPrecondition, "chat_account_required")

	if n := len(stub.seen()); n != 0 {
		t.Fatalf("Victoria got %d requests for a refused caller", n)
	}

	// Monitoring not configured: the operator is told so.
	off := infraToolset(t, operatorID, "", "")
	_, err = off.queryLogs(ctx, queryLogsInput{Query: "*"})
	wantCode(t, err, connect.CodeFailedPrecondition, "infra_unavailable")
}

func TestQueryMetricsInstantKeepsHostAndPath(t *testing.T) {
	stub := newVictoriaStub(t)
	stub.metrics = func(*http.Request) string {
		return `{"resultType":"vector","result":[{"metric":{"job":"node"},"value":[1700000000,"1"]}]}`
	}
	tools := infraToolset(t, operatorID, stub.URL, stub.URL)
	// A query that looks like a path or a second parameter stays the query.
	query := `up{job="node"}&query=x/../../select/logsql/query?#`
	out, err := tools.queryMetrics(context.Background(), queryMetricsInput{Query: query})
	if err != nil {
		t.Fatal(err)
	}
	got := asJSON(t, out)
	if got["result_type"] != "vector" || got["series_total"] != float64(1) || got["truncated"] != false {
		t.Fatalf("answer = %v", got)
	}
	reqs := stub.seen()
	if len(reqs) != 1 {
		t.Fatalf("requests = %d", len(reqs))
	}
	r := reqs[0]
	if r.URL.Path != "/api/v1/query" || r.URL.Query().Get("query") != query || len(r.URL.Query()) != 1 {
		t.Fatalf("request = %s", r.URL)
	}
}

func TestQueryMetricsRangeCapsSeriesAndPoints(t *testing.T) {
	stub := newVictoriaStub(t)
	stub.metrics = func(*http.Request) string { return matrix(40, 600) }
	tools := infraToolset(t, operatorID, stub.URL, stub.URL)
	end := time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC)
	out, err := tools.queryMetrics(context.Background(), queryMetricsInput{
		Query: "up", Start: end.Add(-7 * 24 * time.Hour).Format(time.RFC3339), End: strconv.FormatInt(end.Unix(), 10),
	})
	if err != nil {
		t.Fatal(err)
	}
	answer := out.(metricsAnswer)
	if answer.SeriesTotal != 40 || len(answer.Series) != metricsSeriesMax || !answer.Truncated {
		t.Fatalf("series = %d of %d, truncated %v", len(answer.Series), answer.SeriesTotal, answer.Truncated)
	}
	for _, s := range answer.Series {
		if len(s.Values) != metricsPointsMax {
			t.Fatalf("points = %d", len(s.Values))
		}
	}
	q := stub.seen()[0].URL
	// 7 days over 499 steps: 1213 s keeps the range within 500 points.
	if q.Path != "/api/v1/query_range" || q.Query().Get("step") != "1213s" ||
		q.Query().Get("end") != strconv.FormatInt(end.Unix(), 10) || q.Query().Get("start") != strconv.FormatInt(end.Unix()-7*86400, 10) {
		t.Fatalf("request = %s", q)
	}
}

func TestQueryMetricsRefusesBadRanges(t *testing.T) {
	stub := newVictoriaStub(t)
	stub.metrics = func(*http.Request) string { return matrix(1, 1) }
	tools := infraToolset(t, operatorID, stub.URL, stub.URL)
	ctx := context.Background()
	end := time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC)
	at := func(d time.Duration) string { return end.Add(d).Format(time.RFC3339) }
	cases := map[string]queryMetricsInput{
		"over 7 days":     {Query: "up", Start: at(-7*24*time.Hour - time.Second), End: at(0)},
		"end before":      {Query: "up", Start: at(0), End: at(-time.Hour)},
		"too many points": {Query: "up", Start: at(-time.Hour), End: at(0), Step: "5s"},
		"bad time":        {Query: "up", Start: "yesterday"},
		"step no range":   {Query: "up", Step: "1m"},
		"empty query":     {Query: " "},
	}
	for name, in := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := tools.queryMetrics(ctx, in)
			wantCode(t, err, connect.CodeInvalidArgument, "")
		})
	}
	if n := len(stub.seen()); n != 0 {
		t.Fatalf("Victoria got %d requests for refused queries", n)
	}
	// An hour at 1m is 61 points: accepted.
	if _, err := tools.queryMetrics(ctx, queryMetricsInput{Query: "up", Start: at(-time.Hour), End: at(0), Step: "1m"}); err != nil {
		t.Fatal(err)
	}
}

func TestQueryMetricsPassesQueryErrors(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = fmt.Fprint(w, `{"status":"error","errorType":"422","error":"cannot parse query"}`)
	}))
	defer srv.Close()
	tools := infraToolset(t, operatorID, srv.URL, srv.URL)
	_, err := tools.queryMetrics(context.Background(), queryMetricsInput{Query: "up{"})
	wantCode(t, err, connect.CodeInvalidArgument, "cannot parse query")
}

func TestQueryLogsLimitsAndRange(t *testing.T) {
	stub := newVictoriaStub(t)
	stub.logs = func(*http.Request) string {
		var b strings.Builder
		for i := range 300 {
			fmt.Fprintf(&b, `{"_time":"2026-11-29T05:00:00Z","app":"chat","_msg":"line %d"}`+"\n", i)
		}
		return b.String()
	}
	tools := infraToolset(t, operatorID, stub.URL, stub.URL)
	ctx := context.Background()

	out, err := tools.queryLogs(ctx, queryLogsInput{Query: "level:error"})
	if err != nil {
		t.Fatal(err)
	}
	answer := out.(logsAnswer)
	if answer.Count != logsLimitDefault || len(answer.Lines) != logsLimitDefault || !answer.Truncated {
		t.Fatalf("lines = %d, truncated %v", answer.Count, answer.Truncated)
	}
	if got := asJSON(t, out)["lines"].([]any)[0].(map[string]any)["_msg"]; got != "line 0" {
		t.Fatalf("first line = %v", got)
	}
	q := stub.seen()[0].URL
	start, _ := time.Parse(time.RFC3339Nano, q.Query().Get("start"))
	end, _ := time.Parse(time.RFC3339Nano, q.Query().Get("end"))
	if q.Path != "/select/logsql/query" || q.Query().Get("query") != "level:error" || q.Query().Get("limit") != "50" ||
		end.Sub(start) != 24*time.Hour || time.Since(end) > time.Minute {
		t.Fatalf("request = %s", q)
	}

	out, err = tools.queryLogs(ctx, queryLogsInput{Query: "*", Limit: logsLimitMax})
	if err != nil || out.(logsAnswer).Count != logsLimitMax {
		t.Fatalf("limit 200: %v", err)
	}

	before := len(stub.seen())
	for name, in := range map[string]queryLogsInput{
		"limit over 200": {Query: "*", Limit: 201},
		"negative limit": {Query: "*", Limit: -1},
		"over 24 hours":  {Query: "*", Start: "2026-11-27T00:00:00Z", End: "2026-11-28T00:00:01Z"},
		"empty query":    {Query: ""},
	} {
		_, err := tools.queryLogs(ctx, in)
		var ce *connect.Error
		if !errors.As(err, &ce) || ce.Code() != connect.CodeInvalidArgument {
			t.Fatalf("%s: err = %v", name, err)
		}
	}
	if len(stub.seen()) != before {
		t.Fatal("Victoria got a refused query")
	}
}

func TestInfraStatusSummarizes(t *testing.T) {
	stub := newVictoriaStub(t)
	stub.metrics = func(r *http.Request) string {
		vector := func(series ...string) string {
			return `{"resultType":"vector","result":[` + strings.Join(series, ",") + `]}`
		}
		switch r.URL.Query().Get("query") {
		case queryTargetsTotal:
			return vector(`{"metric":{},"value":[1,"9"]}`)
		case queryTargetsDown:
			return vector(`{"metric":{"__name__":"up","job":"mongodb","instance":"127.0.0.1:9216"},"value":[1,"0"]}`)
		case queryRAM:
			return vector(`{"metric":{},"value":[1,"23.456"]}`)
		case queryDisk:
			return vector(`{"metric":{},"value":[1,"41.2"]}`)
		case queryLoad:
			return vector(`{"metric":{},"value":[1,"NaN"]}`)
		case queryAlerts:
			return vector(`{"metric":{"__name__":"ALERTS","alertname":"TargetDown","alertstate":"firing","severity":"critical"},"value":[1,"1"]}`)
		}
		return vector()
	}
	stub.logs = func(r *http.Request) string {
		if strings.Contains(r.URL.Query().Get("query"), "status:>=500") {
			return `{"site":"chat.hoandat.com","c":"3"}` + "\n" + `{"site":"media-chat.hoandat.com","c":"2"}` + "\n"
		}
		return `{"c":"4"}` + "\n"
	}
	tools := infraToolset(t, operatorID, stub.URL, stub.URL)
	out, err := tools.infraStatus(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	s := out.(infraSummary)
	if s.Targets == nil || s.Targets.Total != 9 || len(s.Targets.Down) != 1 || s.Targets.Down[0]["job"] != "mongodb" {
		t.Fatalf("targets = %+v", s.Targets)
	}
	if s.RAMAvailablePct == nil || *s.RAMAvailablePct != 23.46 || s.DiskFreePct == nil || *s.DiskFreePct != 41.2 || s.Load5 != nil {
		t.Fatalf("host = %v %v %v", s.RAMAvailablePct, s.DiskFreePct, s.Load5)
	}
	if s.AlertsFiring == nil || s.AlertsFiring.Count != 1 || s.AlertsFiring.Alerts[0]["alertname"] != "TargetDown" ||
		s.AlertsFiring.Alerts[0]["alertstate"] != "" {
		t.Fatalf("alerts = %+v", s.AlertsFiring)
	}
	if s.HTTP5xxLastHour == nil || s.HTTP5xxLastHour.Total != 5 || len(s.HTTP5xxLastHour.BySite) != 2 ||
		s.ChatErrorsLastHour == nil || *s.ChatErrorsLastHour != 4 || len(s.Errors) != 0 {
		t.Fatalf("logs = %+v, %v, errors %v", s.HTTP5xxLastHour, s.ChatErrorsLastHour, s.Errors)
	}
}

func TestInfraToolsVictoriaUnreachable(t *testing.T) {
	dead := httptest.NewServer(http.NotFoundHandler())
	deadURL := dead.URL
	dead.Close()
	tools := infraToolset(t, operatorID, deadURL, deadURL)
	ctx := context.Background()

	_, err := tools.queryMetrics(ctx, queryMetricsInput{Query: "up"})
	wantCode(t, err, connect.CodeUnavailable, "victoria_metrics_unavailable")
	_, err = tools.queryLogs(ctx, queryLogsInput{Query: "*"})
	wantCode(t, err, connect.CodeUnavailable, "victoria_logs_unavailable")
	_, err = tools.infraStatus(ctx)
	wantCode(t, err, connect.CodeUnavailable, "unavailable")

	// Only VictoriaLogs down: the summary keeps the metrics and names the
	// sections it could not read.
	stub := newVictoriaStub(t)
	stub.metrics = func(*http.Request) string { return `{"resultType":"vector","result":[]}` }
	partial := infraToolset(t, operatorID, stub.URL, deadURL)
	out, err := partial.infraStatus(ctx)
	if err != nil {
		t.Fatal(err)
	}
	s := out.(infraSummary)
	if s.Targets == nil || s.HTTP5xxLastHour != nil || !strings.Contains(s.Errors["http_5xx_last_hour"], "victoria_logs_unavailable") {
		t.Fatalf("summary = %+v", s)
	}

	// A tool error result, not a server error.
	res := tools.errorResult(ctx, "query_metrics", errMetricsUnavailable)
	if !res.IsError || !strings.Contains(res.Content[0].(*mcp.TextContent).Text, `"code":"unavailable"`) {
		t.Fatalf("result = %+v", res)
	}
}

func TestQueryLogsDropsClientAddresses(t *testing.T) {
	got := string(withoutClientIPs([]byte(`{"_msg":"GET / from 203.0.113.7","client_ip":"203.0.113.7","status":"200"}`)))
	if strings.Contains(got, "203.0.113.7") || strings.Contains(got, "client_ip") || !strings.Contains(got, `"status":"200"`) {
		t.Fatalf("line %s", got)
	}
	if plain := string(withoutClientIPs([]byte("raw 2001:db8:0:1::5 line"))); strings.Contains(plain, "2001:db8") {
		t.Fatalf("plain %s", plain)
	}
}
