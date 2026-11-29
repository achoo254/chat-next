package chatmcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"connectrpc.com/connect"
)

// The operators' infrastructure tools read the Victoria stack on the same
// server over loopback: VictoriaMetrics (PromQL/MetricsQL) and VictoriaLogs
// (LogsQL, chat logs only, scrubbed by the collector before they were
// stored). The base origins are fixed by the configuration (loopback only);
// a tool's query only ever becomes a query-string value, so it cannot change
// the host or the path, and redirects are not followed.

const (
	// victoriaTimeout bounds one call to VictoriaMetrics or VictoriaLogs.
	victoriaTimeout = 10 * time.Second
	// metricsBodyMax bounds a VictoriaMetrics answer read into memory.
	metricsBodyMax = 8 << 20
	// logsBodyMax bounds a VictoriaLogs answer read into memory.
	logsBodyMax = 2 << 20
	// victoriaErrorMax bounds the error text of Victoria passed to the model.
	victoriaErrorMax = 500
)

// victoria queries the two Victoria services.
type victoria struct {
	metrics *url.URL
	logs    *url.URL
	client  *http.Client
}

// newVictoria parses the two origins; both empty turns the tools off (nil).
func newVictoria(metricsURL, logsURL string) (*victoria, error) {
	if metricsURL == "" && logsURL == "" {
		return nil, nil
	}
	v := &victoria{client: &http.Client{
		// No proxy, no redirect: the request goes to the configured origin
		// and nowhere else.
		Transport:     &http.Transport{Proxy: nil, MaxIdleConns: 4, IdleConnTimeout: time.Minute},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
	for _, o := range []struct {
		raw string
		dst **url.URL
	}{{metricsURL, &v.metrics}, {logsURL, &v.logs}} {
		u, err := url.Parse(o.raw)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return nil, errors.New("chatmcp: the Victoria URLs must be http(s) origins")
		}
		*o.dst = &url.URL{Scheme: u.Scheme, Host: u.Host}
	}
	return v, nil
}

var (
	errMetricsUnavailable = connect.NewError(connect.CodeUnavailable,
		errors.New("victoria_metrics_unavailable: VictoriaMetrics did not answer; retry later"))
	errLogsUnavailable = connect.NewError(connect.CodeUnavailable,
		errors.New("victoria_logs_unavailable: VictoriaLogs did not answer; retry later"))
)

// get sends GET base+path?params and returns the body (at most bodyMax bytes;
// truncated reports a longer body). A Victoria error status becomes
// invalid_argument carrying Victoria's message (a bad query, mostly).
func (v *victoria) get(ctx context.Context, base *url.URL, path string, params url.Values, bodyMax int64, unavailable error,
) (body []byte, truncated bool, err error) {
	ctx, cancel := context.WithTimeout(ctx, victoriaTimeout)
	defer cancel()
	u := *base
	u.Path = path
	u.RawQuery = params.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, false, unavailable
	}
	resp, err := v.client.Do(req)
	if err != nil {
		return nil, false, unavailable
	}
	defer func() { _ = resp.Body.Close() }()
	body, err = io.ReadAll(io.LimitReader(resp.Body, bodyMax+1))
	if err != nil {
		return nil, false, unavailable
	}
	if int64(len(body)) > bodyMax {
		body, truncated = body[:bodyMax], true
	}
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return body, truncated, nil
	case resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusUnprocessableEntity:
		return nil, false, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("query_rejected: %s", victoriaMessage(body)))
	default:
		return nil, false, unavailable
	}
}

// victoriaMessage is the error text of a Victoria answer: the "error" field
// of VictoriaMetrics' JSON, or VictoriaLogs' plain text, cut short.
func victoriaMessage(body []byte) string {
	var vmErr struct {
		Error string `json:"error"`
	}
	msg := strings.TrimSpace(string(body))
	if json.Unmarshal(body, &vmErr) == nil && vmErr.Error != "" {
		msg = vmErr.Error
	}
	if len(msg) > victoriaErrorMax {
		msg = msg[:victoriaErrorMax]
		for !utf8.ValidString(msg) {
			msg = msg[:len(msg)-1]
		}
		msg += "…"
	}
	if msg == "" {
		msg = "the query was rejected"
	}
	return msg
}

// promResult is the data of a VictoriaMetrics query answer.
type promResult struct {
	ResultType string          `json:"resultType"`
	Result     json.RawMessage `json:"result"`
}

// promSeries is one series of a vector or matrix answer.
type promSeries struct {
	Metric map[string]string `json:"metric"`
	Value  json.RawMessage   `json:"value,omitempty"`
	Values []json.RawMessage `json:"values,omitempty"`
}

// promQuery runs /api/v1/query (instant) or /api/v1/query_range.
func (v *victoria) promQuery(ctx context.Context, path string, params url.Values) (promResult, error) {
	if v.metrics == nil {
		return promResult{}, errMetricsUnavailable
	}
	body, truncated, err := v.get(ctx, v.metrics, path, params, metricsBodyMax, errMetricsUnavailable)
	if err != nil {
		return promResult{}, err
	}
	if truncated {
		return promResult{}, connect.NewError(connect.CodeResourceExhausted,
			fmt.Errorf("result_too_large: the answer is over %d MiB; select fewer series (aggregate, topk) or use a larger step", metricsBodyMax>>20))
	}
	var answer struct {
		Status string     `json:"status"`
		Data   promResult `json:"data"`
	}
	if err := json.Unmarshal(body, &answer); err != nil || answer.Status != "success" {
		return promResult{}, errMetricsUnavailable
	}
	return answer.Data, nil
}

// instantSamples runs an instant query and returns its finite samples.
func (v *victoria) instantSamples(ctx context.Context, query string) ([]sample, error) {
	data, err := v.promQuery(ctx, "/api/v1/query", url.Values{"query": {query}})
	if err != nil {
		return nil, err
	}
	var series []promSeries
	if data.ResultType != "vector" || json.Unmarshal(data.Result, &series) != nil {
		return nil, nil
	}
	var out []sample
	for _, s := range series {
		var pair [2]any
		if json.Unmarshal(s.Value, &pair) != nil {
			continue
		}
		if f, ok := sampleValue(pair[1]); ok {
			out = append(out, sample{labels: s.Metric, value: f})
		}
	}
	return out, nil
}

// logsQuery runs a LogsQL query and returns its lines (JSON objects), at
// most limit of them; truncated reports an answer cut by the size bound.
// ipPattern matches IPv4 addresses and IPv6 addresses of three or more groups.
var ipPattern = regexp.MustCompile(`\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:[0-9A-Fa-f]{1,4}:){3,7}[0-9A-Fa-f]{1,4}\b`)

// withoutClientIPs is one log line as it may reach an AI: the nginx lines keep
// the client's address (client_ip), which is the users' personal data, so the
// field is dropped and any address left in the text is masked.
func withoutClientIPs(line []byte) json.RawMessage {
	var fields map[string]any
	if json.Unmarshal(line, &fields) == nil && fields != nil {
		delete(fields, "client_ip")
		for k, v := range fields {
			if s, ok := v.(string); ok {
				fields[k] = ipPattern.ReplaceAllString(s, "[ip]")
			}
		}
		if out, err := json.Marshal(fields); err == nil {
			return out
		}
	}
	text, _ := json.Marshal(ipPattern.ReplaceAllString(string(line), "[ip]"))
	return text
}

func (v *victoria) logsQuery(ctx context.Context, params url.Values, limit int) (lines []json.RawMessage, truncated bool, err error) {
	if v.logs == nil {
		return nil, false, errLogsUnavailable
	}
	body, cut, err := v.get(ctx, v.logs, "/select/logsql/query", params, logsBodyMax, errLogsUnavailable)
	if err != nil {
		return nil, false, err
	}
	if cut {
		// Keep only the complete lines.
		if i := bytes.LastIndexByte(body, '\n'); i >= 0 {
			body = body[:i]
		} else {
			body = nil
		}
	}
	sc := bufio.NewScanner(bytes.NewReader(body))
	sc.Buffer(make([]byte, 0, 64<<10), logsBodyMax)
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 {
			continue
		}
		if len(lines) == limit {
			return lines, true, nil
		}
		lines = append(lines, withoutClientIPs(line))
	}
	if sc.Err() != nil {
		return nil, false, errLogsUnavailable
	}
	return lines, cut, nil
}
