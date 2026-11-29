package chatmcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Limits of the infrastructure tools.
const (
	metricsRangeMax  = 7 * 24 * time.Hour
	metricsPointsMax = 500
	metricsSeriesMax = 30
	logsRangeMax     = 24 * time.Hour
	logsLimitDefault = 50
	logsLimitMax     = 200
	// statusListMax bounds the down targets and firing alerts infra_status
	// lists.
	statusListMax = 50
)

var (
	errOperatorOnly = connect.NewError(connect.CodePermissionDenied,
		errors.New("operator_only: infrastructure tools are only for the chat's operators (CHAT_OPERATOR_USER_IDS)"))
	errInfraOff = connect.NewError(connect.CodeFailedPrecondition,
		errors.New("infra_unavailable: monitoring is not configured on this server"))
)

type queryMetricsInput struct {
	Query string `json:"query" jsonschema:"PromQL/MetricsQL expression"`
	Start string `json:"start,omitempty" jsonschema:"range start, RFC 3339 or Unix seconds; omit for an instant query"`
	End   string `json:"end,omitempty" jsonschema:"range end (or the instant's time), RFC 3339 or Unix seconds; default now"`
	Step  string `json:"step,omitempty" jsonschema:"range step, a duration like 30s, 5m, 1h or seconds; default fits 500 points"`
}

type queryLogsInput struct {
	Query string `json:"query" jsonschema:"LogsQL query, e.g. level:error or app:chat _msg:timeout"`
	Limit int    `json:"limit,omitempty" jsonschema:"newest lines returned, 1 to 200; 0 means 50"`
	Start string `json:"start,omitempty" jsonschema:"RFC 3339 or Unix seconds; default 24 hours before end"`
	End   string `json:"end,omitempty" jsonschema:"RFC 3339 or Unix seconds; default now"`
}

// infraTools let the chat's operators read the server's monitoring. They
// are read-only, need chat:read, and refuse everyone outside
// CHAT_OPERATOR_USER_IDS.
func infraTools() []toolDef {
	return []toolDef{
		{"infra_status", ScopeChatRead, func(s *mcp.Server, t *toolset) {
			addTool(s, t, &mcp.Tool{Name: "infra_status", Description: "Operators only. Summary of the server: scrape targets up and down, RAM available, disk free, load, alerts firing, HTTP 5xx and chat errors in the last hour. A section Victoria could not answer is listed under errors.", Annotations: readOnly},
				func(ctx context.Context, _ noInput) (any, error) { return t.infraStatus(ctx) })
		}},
		{"query_metrics", ScopeChatRead, func(s *mcp.Server, t *toolset) {
			addTool(s, t, &mcp.Tool{Name: "query_metrics", Description: "Operators only. Run a PromQL/MetricsQL query on VictoriaMetrics: instant without start, range with start (at most 7 days, 500 points per series). At most 30 series are returned (series_total counts all).", Annotations: readOnly},
				t.queryMetrics)
		}},
		{"query_logs", ScopeChatRead, func(s *mcp.Server, t *toolset) {
			addTool(s, t, &mcp.Tool{Name: "query_logs", Description: "Operators only. Run a LogsQL query on VictoriaLogs (chat app and its nginx logs, already scrubbed of personal data; client addresses are removed) over at most 24 hours; returns the newest lines as JSON objects.", Annotations: readOnly},
				t.queryLogs)
		}},
	}
}

// operatorVictoria returns the Victoria client when the caller is an
// operator.
func (t *toolset) operatorVictoria() (*victoria, error) {
	if !t.c.hasAccount {
		return nil, errNoChatAccount
	}
	if !slices.Contains(t.h.cfg.Operators, t.c.user.ID) {
		return nil, errOperatorOnly
	}
	if t.h.victoria == nil {
		return nil, errInfraOff
	}
	return t.h.victoria, nil
}

func invalidArg(format string, args ...any) error {
	return connect.NewError(connect.CodeInvalidArgument, fmt.Errorf(format, args...))
}

// parseTime reads RFC 3339 or Unix seconds (fractions allowed).
func parseTime(name, raw string) (time.Time, error) {
	if ts, err := time.Parse(time.RFC3339Nano, raw); err == nil {
		return ts, nil
	}
	if secs, err := strconv.ParseFloat(raw, 64); err == nil && secs >= 0 && secs < 1e11 {
		whole, frac := math.Modf(secs)
		return time.Unix(int64(whole), int64(frac*1e9)), nil
	}
	return time.Time{}, invalidArg("%s must be RFC 3339 (2026-11-29T08:00:00+07:00) or Unix seconds", name)
}

// parseStep reads a Go duration (30s, 5m, 1h) or a number of seconds.
func parseStep(raw string) (time.Duration, error) {
	d, err := time.ParseDuration(raw)
	if err != nil {
		secs, ferr := strconv.ParseFloat(raw, 64)
		if ferr != nil {
			return 0, invalidArg("step must be a duration like 30s, 5m, 1h or a number of seconds")
		}
		d = time.Duration(secs * float64(time.Second))
	}
	if d < time.Second {
		return 0, invalidArg("step must be at least 1s")
	}
	return d, nil
}

// timeRange reads optional start and end: end defaults to now and start to
// end minus def; the range must be positive and at most maxRange.
func timeRange(startRaw, endRaw string, def, maxRange time.Duration) (start, end time.Time, err error) {
	end = time.Now()
	if endRaw != "" {
		if end, err = parseTime("end", endRaw); err != nil {
			return
		}
	}
	start = end.Add(-def)
	if startRaw != "" {
		if start, err = parseTime("start", startRaw); err != nil {
			return
		}
	}
	switch {
	case !end.After(start):
		err = invalidArg("start must be before end")
	case end.Sub(start) > maxRange:
		err = invalidArg("the time range is at most %s", humanDuration(maxRange))
	}
	return
}

func humanDuration(d time.Duration) string {
	if d%(24*time.Hour) == 0 {
		return fmt.Sprintf("%d days", d/(24*time.Hour))
	}
	return d.String()
}

func formatUnix(ts time.Time) string {
	return strconv.FormatFloat(float64(ts.UnixMilli())/1000, 'f', -1, 64)
}

// metricsAnswer is the answer of query_metrics.
type metricsAnswer struct {
	ResultType  string          `json:"result_type"`
	Series      []promSeries    `json:"series,omitempty"`
	Result      json.RawMessage `json:"result,omitempty"` // scalar and string answers
	SeriesTotal int             `json:"series_total"`
	Truncated   bool            `json:"truncated"`
	Step        string          `json:"step,omitempty"`
}

func (t *toolset) queryMetrics(ctx context.Context, in queryMetricsInput) (any, error) {
	v, err := t.operatorVictoria()
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(in.Query) == "" {
		return nil, invalidArg("query is required")
	}
	params := url.Values{"query": {in.Query}}
	path := "/api/v1/query"
	var step time.Duration
	if in.Start == "" {
		if in.Step != "" {
			return nil, invalidArg("step needs start (a range query)")
		}
		if in.End != "" {
			at, err := parseTime("end", in.End)
			if err != nil {
				return nil, err
			}
			params.Set("time", formatUnix(at))
		}
	} else {
		start, end, err := timeRange(in.Start, in.End, 0, metricsRangeMax)
		if err != nil {
			return nil, err
		}
		span := end.Sub(start)
		// A range has span/step + 1 points; minStep is the smallest whole
		// second keeping that within metricsPointsMax.
		minSecs := math.Ceil(span.Seconds() / float64(metricsPointsMax-1))
		minStep := time.Duration(max(1, minSecs)) * time.Second
		step = minStep
		if in.Step != "" {
			if step, err = parseStep(in.Step); err != nil {
				return nil, err
			}
			if step < minStep {
				return nil, invalidArg("step %s gives more than %d points per series over this range; use at least %s", step, metricsPointsMax, minStep)
			}
		}
		path = "/api/v1/query_range"
		params.Set("start", formatUnix(start))
		params.Set("end", formatUnix(end))
		params.Set("step", strconv.FormatFloat(step.Seconds(), 'f', -1, 64)+"s")
	}
	data, err := v.promQuery(ctx, path, params)
	if err != nil {
		return nil, err
	}
	out := metricsAnswer{ResultType: data.ResultType}
	if step > 0 {
		out.Step = step.String()
	}
	if data.ResultType != "vector" && data.ResultType != "matrix" {
		out.Result = data.Result
		return out, nil
	}
	var series []promSeries
	if err := json.Unmarshal(data.Result, &series); err != nil {
		return nil, errMetricsUnavailable
	}
	out.SeriesTotal = len(series)
	if len(series) > metricsSeriesMax {
		series, out.Truncated = series[:metricsSeriesMax], true
	}
	for i := range series {
		if len(series[i].Values) > metricsPointsMax {
			series[i].Values, out.Truncated = series[i].Values[:metricsPointsMax], true
		}
	}
	out.Series = series
	if out.Series == nil {
		out.Series = []promSeries{}
	}
	return out, nil
}

// logsAnswer is the answer of query_logs.
type logsAnswer struct {
	Lines     []json.RawMessage `json:"lines"`
	Count     int               `json:"count"`
	Truncated bool              `json:"truncated"`
	Start     string            `json:"start"`
	End       string            `json:"end"`
}

func (t *toolset) queryLogs(ctx context.Context, in queryLogsInput) (any, error) {
	v, err := t.operatorVictoria()
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(in.Query) == "" {
		return nil, invalidArg("query is required")
	}
	limit := in.Limit
	switch {
	case limit == 0:
		limit = logsLimitDefault
	case limit < 0 || limit > logsLimitMax:
		return nil, invalidArg("limit must be 1 to %d", logsLimitMax)
	}
	start, end, err := timeRange(in.Start, in.End, logsRangeMax, logsRangeMax)
	if err != nil {
		return nil, err
	}
	lines, truncated, err := v.logsQuery(ctx, url.Values{
		"query": {in.Query}, "limit": {strconv.Itoa(limit)},
		"start": {start.UTC().Format(time.RFC3339Nano)}, "end": {end.UTC().Format(time.RFC3339Nano)},
	}, limit)
	if err != nil {
		return nil, err
	}
	if lines == nil {
		lines = []json.RawMessage{}
	}
	return logsAnswer{
		Lines: lines, Count: len(lines), Truncated: truncated,
		Start: start.UTC().Format(time.RFC3339), End: end.UTC().Format(time.RFC3339),
	}, nil
}

// sample is one value of an instant vector.
type sample struct {
	labels map[string]string
	value  float64
}

// sampleValue reads the value of a [time, "value"] pair; NaN and infinities
// are not values.
func sampleValue(raw any) (float64, bool) {
	s, ok := raw.(string)
	if !ok {
		return 0, false
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, false
	}
	return f, true
}

// infraSummary is the answer of infra_status. A field is missing when its
// query failed; errors then names it.
type infraSummary struct {
	Targets            *targetsStatus    `json:"targets,omitempty"`
	RAMAvailablePct    *float64          `json:"ram_available_pct,omitempty"`
	DiskFreePct        *float64          `json:"disk_free_pct,omitempty"`
	Load5              *float64          `json:"load5,omitempty"`
	AlertsFiring       *alertsStatus     `json:"alerts_firing,omitempty"`
	HTTP5xxLastHour    *http5xxStatus    `json:"http_5xx_last_hour,omitempty"`
	ChatErrorsLastHour *int64            `json:"chat_errors_last_hour,omitempty"`
	Errors             map[string]string `json:"errors,omitempty"`
}

type targetsStatus struct {
	Total int                 `json:"total"`
	Down  []map[string]string `json:"down"`
}

type alertsStatus struct {
	Count  int                 `json:"count"`
	Alerts []map[string]string `json:"alerts"`
}

type http5xxStatus struct {
	Total  int64       `json:"total"`
	BySite []siteCount `json:"by_site"`
}

type siteCount struct {
	Site  string `json:"site"`
	Count int64  `json:"count"`
}

// Queries of infra_status (as Tiểu Đệ's /maychu).
const (
	queryTargetsTotal = `count(up)`
	queryTargetsDown  = `up == 0`
	queryRAM          = `100 * node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes`
	queryDisk         = `min(100 * node_filesystem_avail_bytes{mountpoint="/",fstype!~"tmpfs|overlay"} / node_filesystem_size_bytes{mountpoint="/",fstype!~"tmpfs|overlay"})`
	queryLoad         = `node_load5`
	queryAlerts       = `ALERTS{alertstate="firing"}`
	logs5xx           = `_time:1h app:nginx status:>=500 | stats by (site) count() c`
	logsChatErrors    = `_time:1h app:chat level:error | stats count() c`
)

func (t *toolset) infraStatus(ctx context.Context) (any, error) {
	v, err := t.operatorVictoria()
	if err != nil {
		return nil, err
	}
	var (
		out      infraSummary
		mu       sync.Mutex
		wg       sync.WaitGroup
		failures []error
		queries  int
	)
	fail := func(section string, err error) {
		mu.Lock()
		defer mu.Unlock()
		if out.Errors == nil {
			out.Errors = map[string]string{}
		}
		msg := err.Error()
		var ce *connect.Error
		if errors.As(err, &ce) {
			msg = ce.Message()
		}
		out.Errors[section] = msg
		failures = append(failures, err)
	}
	metric := func(section, query string, set func([]sample)) {
		queries++
		wg.Go(func() {
			samples, err := v.instantSamples(ctx, query)
			if err != nil {
				fail(section, err)
				return
			}
			mu.Lock()
			defer mu.Unlock()
			set(samples)
		})
	}
	first := func(dst **float64) func([]sample) {
		return func(s []sample) {
			if len(s) > 0 {
				*dst = ptr(math.Round(s[0].value*100) / 100)
			}
		}
	}
	logs := func(section, query string, set func([]map[string]string)) {
		queries++
		wg.Go(func() {
			lines, _, err := v.logsQuery(ctx, url.Values{"query": {query}}, statusListMax)
			if err != nil {
				fail(section, err)
				return
			}
			var rows []map[string]string
			for _, line := range lines {
				var row map[string]string
				if json.Unmarshal(line, &row) == nil {
					rows = append(rows, row)
				}
			}
			mu.Lock()
			defer mu.Unlock()
			set(rows)
		})
	}

	var total, down []sample
	var totalOK, downOK bool
	metric("targets", queryTargetsTotal, func(s []sample) { total, totalOK = s, true })
	metric("targets_down", queryTargetsDown, func(s []sample) { down, downOK = s, true })
	metric("ram_available_pct", queryRAM, first(&out.RAMAvailablePct))
	metric("disk_free_pct", queryDisk, first(&out.DiskFreePct))
	metric("load5", queryLoad, first(&out.Load5))
	metric("alerts_firing", queryAlerts, func(s []sample) {
		a := &alertsStatus{Count: len(s), Alerts: []map[string]string{}}
		for _, x := range s[:min(len(s), statusListMax)] {
			labels := map[string]string{}
			for k, val := range x.labels {
				if k != "__name__" && k != "alertstate" {
					labels[k] = val
				}
			}
			a.Alerts = append(a.Alerts, labels)
		}
		out.AlertsFiring = a
	})
	logs("http_5xx_last_hour", logs5xx, func(rows []map[string]string) {
		h := &http5xxStatus{BySite: []siteCount{}}
		for _, r := range rows {
			n, _ := strconv.ParseInt(r["c"], 10, 64)
			h.Total += n
			h.BySite = append(h.BySite, siteCount{Site: r["site"], Count: n})
		}
		out.HTTP5xxLastHour = h
	})
	logs("chat_errors_last_hour", logsChatErrors, func(rows []map[string]string) {
		var n int64
		if len(rows) > 0 {
			n, _ = strconv.ParseInt(rows[0]["c"], 10, 64)
		}
		out.ChatErrorsLastHour = &n
	})
	wg.Wait()

	if totalOK && downOK {
		ts := &targetsStatus{Down: []map[string]string{}}
		if len(total) > 0 {
			ts.Total = int(total[0].value)
		}
		for _, s := range down[:min(len(down), statusListMax)] {
			ts.Down = append(ts.Down, map[string]string{"job": s.labels["job"], "instance": s.labels["instance"]})
		}
		out.Targets = ts
	}
	// No query answered: Victoria is down, which is a tool error.
	if len(failures) == queries {
		return nil, failures[0]
	}
	return out, nil
}
