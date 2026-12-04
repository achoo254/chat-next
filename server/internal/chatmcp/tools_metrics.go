package chatmcp

import (
	"context"
	"errors"
	"fmt"
	"time"

	"app.local/server/internal/metrics"
	"connectrpc.com/connect"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// The metric boards' read-only tools (ADR 0036, phase 7), for the AI
// analysis the owner's tunelo machine runs: they answer only numbers per
// metric and period, the names of boards, metrics and sources, alerts,
// suggestions and the owner's own notes; never a message, a file or a
// webhook body, nor an id that leads to one. Listed only while metric
// boards are on; an account they are not open to gets metrics_disabled.

const metricsInstructions = "Metric boards: metrics_boards lists the boards with their metrics and sources, metrics_series reads the numbers of a board's metrics per period (from and to are YYYY-MM-DD), metrics_alerts the open alerts, metrics_suggestions the suggestions of earlier analyses (never repeat a dismissed one). They hold numbers and names only."

type metricsSeriesInput struct {
	BoardID  int64  `json:"board_id" jsonschema:"the board, from metrics_boards"`
	MetricID int64  `json:"metric_id,omitempty" jsonschema:"one metric of the board; omit for all of them"`
	From     string `json:"from" jsonschema:"first day, YYYY-MM-DD: periods starting on or after it"`
	To       string `json:"to" jsonschema:"last day, YYYY-MM-DD, at most 400 days after from"`
}

type metricsBoardInput struct {
	BoardID int64 `json:"board_id" jsonschema:"the board, from metrics_boards"`
}

type metricsSuggestionsInput struct {
	BoardID int64  `json:"board_id" jsonschema:"the board, from metrics_boards"`
	Status  string `json:"status,omitempty" jsonschema:"new, watching or dismissed; omit for all"`
}

var saigon = time.FixedZone("ICT", 7*60*60)

func metricsTools() []toolDef {
	return []toolDef{
		{"metrics_boards", ScopeChatRead, func(s *mcp.Server, t *toolset) {
			addTool(s, t, &mcp.Tool{Name: "metrics_boards", Description: "The user's metric boards: each with its metrics (name, unit, period, target) and sources (name, kind, status, last day read).", Annotations: readOnly},
				func(ctx context.Context, _ noInput) (any, error) {
					return metricsRun(t, func(owner int64) (any, error) {
						list, err := t.h.cfg.Metrics.ToolBoards(ctx, owner)
						return map[string]any{"boards": list}, err
					})
				})
		}},
		{"metrics_series", ScopeChatRead, func(s *mcp.Server, t *toolset) {
			addTool(s, t, &mcp.Tool{Name: "metrics_series", Description: "Numbers of a board's metrics per period between from and to (YYYY-MM-DD, at most 400 days): each period's value and each source's, with the user's notes on those periods.", Annotations: readOnly},
				func(ctx context.Context, in metricsSeriesInput) (any, error) {
					return metricsRun(t, func(owner int64) (any, error) {
						from, err1 := time.ParseInLocation(time.DateOnly, in.From, saigon)
						to, err2 := time.ParseInLocation(time.DateOnly, in.To, saigon)
						if err1 != nil || err2 != nil {
							return nil, fmt.Errorf("%w: from and to are YYYY-MM-DD", metrics.ErrInvalid)
						}
						return t.h.cfg.Metrics.ToolSeriesOf(ctx, owner, in.BoardID, in.MetricID, from, to)
					})
				})
		}},
		{"metrics_alerts", ScopeChatRead, func(s *mcp.Server, t *toolset) {
			addTool(s, t, &mcp.Tool{Name: "metrics_alerts", Description: "Open alerts of a board: a quiet source, a swing of a metric, a template that stopped matching.", Annotations: readOnly},
				func(ctx context.Context, in metricsBoardInput) (any, error) {
					return metricsRun(t, func(owner int64) (any, error) {
						list, err := t.h.cfg.Metrics.ToolAlerts(ctx, owner, in.BoardID)
						return map[string]any{"alerts": list}, err
					})
				})
		}},
		{"metrics_suggestions", ScopeChatRead, func(s *mcp.Server, t *toolset) {
			addTool(s, t, &mcp.Tool{Name: "metrics_suggestions", Description: "Suggestions earlier analyses of a board left, with their status (new, watching, dismissed by the user).", Annotations: readOnly},
				func(ctx context.Context, in metricsSuggestionsInput) (any, error) {
					return metricsRun(t, func(owner int64) (any, error) {
						list, err := t.h.cfg.Metrics.ToolSuggestions(ctx, owner, in.BoardID, in.Status)
						return map[string]any{"suggestions": list}, err
					})
				})
		}},
	}
}

// metricsRun runs fn for the caller's chat account and maps the errors of
// package metrics.
func metricsRun(t *toolset, fn func(owner int64) (any, error)) (any, error) {
	if !t.c.hasAccount {
		return nil, errNoChatAccount
	}
	out, err := fn(t.c.user.ID)
	switch {
	case err == nil:
		return out, nil
	case errors.Is(err, metrics.ErrDisabled):
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("metrics_disabled: metric boards are not open to this account"))
	case errors.Is(err, metrics.ErrNotFound):
		return nil, connect.NewError(connect.CodeNotFound, errors.New("metrics_not_found: no such board or metric of the user"))
	case errors.Is(err, metrics.ErrInvalid):
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("metrics_invalid: %w", err))
	}
	return nil, err
}
