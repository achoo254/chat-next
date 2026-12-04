package machineapi

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/metrics"
	"app.local/server/internal/ratelimit"
	"app.local/server/internal/store"
	"connectrpc.com/connect"
)

// The AI analyses of metric boards (ADR 0036): the owner's chosen machine
// asks which boards it analyses and posts each analysis back. The rules
// (one analysis per board, kind and period, the Knowledge document, the
// Assistant's message) live in package metrics; this file authenticates
// the machine, picks the chosen one and applies its budget.

// MetricsAnalyzer serves the machine side of the analyses (metrics.Service).
type MetricsAnalyzer interface {
	AnalysisJobs(ctx context.Context, owner int64) ([]metrics.AnalysisBoard, error)
	PostAnalysis(ctx context.Context, owner int64, in metrics.AnalysisInput) (metrics.AnalysisStored, error)
}

var (
	// limitMetricsJobs bounds the job reads of one machine (every few
	// minutes, and after an analysis).
	limitMetricsJobs = ratelimit.Rule{Rate: 0.1, Burst: 20}
	// limitMetricsPosts bounds the analyses one machine posts.
	limitMetricsPosts = ratelimit.Rule{Rate: 0.05, Burst: 20}

	analysisKindNames = map[appv1.MetricAnalysisKind]string{
		appv1.MetricAnalysisKind_METRIC_ANALYSIS_KIND_WEEK:  "week",
		appv1.MetricAnalysisKind_METRIC_ANALYSIS_KIND_MONTH: "month",
	}
	saigon = time.FixedZone("ICT", 7*60*60)
)

// metricsMachine authenticates a live machine for the analyses and applies
// the budget rule of the call.
func (s *Service) metricsMachine(ctx context.Context, req connect.AnyRequest, rule ratelimit.Rule, key string) (store.AuthenticatedMachine, error) {
	if s.cfg.Metrics == nil {
		return store.AuthenticatedMachine{}, connect.NewError(connect.CodeFailedPrecondition, errors.New("metrics_disabled: metric boards are not turned on"))
	}
	machine, err := s.liveMachine(ctx, req)
	if err != nil {
		return machine, err
	}
	if !s.limiter.Allow(rule, key+":"+strconv.FormatInt(machine.ID, 10)) {
		return machine, connect.NewError(connect.CodeResourceExhausted, errors.New("rate_limited: too many calls; retry later"))
	}
	return machine, nil
}

// metricsCallError maps an error of package metrics.
func (s *Service) metricsCallError(ctx context.Context, procedure string, err error) error {
	switch {
	case errors.Is(err, metrics.ErrDisabled):
		return connect.NewError(connect.CodeFailedPrecondition, errors.New("metrics_disabled: metric boards are not open to this account"))
	case errors.Is(err, metrics.ErrNotFound):
		return connect.NewError(connect.CodeNotFound, fmt.Errorf("metrics_not_found: %w", err))
	case errors.Is(err, metrics.ErrInvalid):
		return connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("metrics_invalid: %w", err))
	}
	return s.internal(ctx, procedure, err)
}

func dateOf(t *time.Time) string {
	if t == nil {
		return ""
	}
	return t.In(saigon).Format(time.DateOnly)
}

func unixOf(t *time.Time) int64 {
	if t == nil {
		return 0
	}
	return t.Unix()
}

func (s *Service) ListMetricsAnalysisJobs(ctx context.Context, req *connect.Request[appv1.ListMetricsAnalysisJobsRequest]) (*connect.Response[appv1.ListMetricsAnalysisJobsResponse], error) {
	machine, err := s.metricsMachine(ctx, req, limitMetricsJobs, "metricsjobs")
	if err != nil {
		return nil, err
	}
	// The owner's one machine for such work, as for the inbox.
	chosen, err := s.store.InboxTriageMachine(ctx, s.cfg.TenantID, machine.UserID)
	if err != nil {
		return nil, s.internal(ctx, req.Spec().Procedure, err)
	}
	boards, err := s.cfg.Metrics.AnalysisJobs(ctx, machine.UserID)
	if err != nil {
		return nil, s.metricsCallError(ctx, req.Spec().Procedure, err)
	}
	out := &appv1.ListMetricsAnalysisJobsResponse{Chosen: chosen.MachineID == machine.ID}
	if !out.Chosen {
		return connect.NewResponse(out), nil
	}
	for _, b := range boards {
		out.Boards = append(out.Boards, &appv1.MetricsAnalysisBoard{
			BoardId: b.ID, Name: b.Name, Weekly: b.Weekly, Monthly: b.Monthly, RequestedAt: unixOf(b.RequestedAt),
			LastWeekStart: dateOf(b.LastWeek), LastMonthStart: dateOf(b.LastMonth), LastWrittenAt: unixOf(b.LastWrittenAt),
		})
	}
	return connect.NewResponse(out), nil
}

func (s *Service) PostMetricsAnalysis(ctx context.Context, req *connect.Request[appv1.PostMetricsAnalysisRequest]) (*connect.Response[appv1.PostMetricsAnalysisResponse], error) {
	machine, err := s.metricsMachine(ctx, req, limitMetricsPosts, "metricspost")
	if err != nil {
		return nil, err
	}
	m := req.Msg
	kind, ok := analysisKindNames[m.GetKind()]
	if !ok {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("metrics_invalid: kind is WEEK or MONTH"))
	}
	start, err := time.ParseInLocation(time.DateOnly, m.GetPeriodStart(), saigon)
	if err != nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("metrics_invalid: period_start is YYYY-MM-DD"))
	}
	stored, err := s.cfg.Metrics.PostAnalysis(ctx, machine.UserID, metrics.AnalysisInput{
		BoardID: m.GetBoardId(), Kind: kind, PeriodStart: start, Markdown: m.GetMarkdown(), Suggestions: m.GetSuggestions(),
		SourcesUsed: m.GetSourcesUsed(), NeedsReview: m.GetNeedsReview(),
	})
	if err != nil {
		return nil, s.metricsCallError(ctx, req.Spec().Procedure, err)
	}
	if stored.Stored {
		s.logger.Info("metric analysis stored", "machine_id", machine.ID, "user_id", machine.UserID, "board_id", m.GetBoardId(),
			"kind", kind, "needs_review", m.GetNeedsReview())
	}
	return connect.NewResponse(&appv1.PostMetricsAnalysisResponse{Stored: stored.Stored, AnalysisId: stored.ID, KbDocumentId: stored.KBDocumentID}), nil
}
