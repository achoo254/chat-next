package rpc

import (
	"context"
	"fmt"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/chat"
	"app.local/server/internal/metrics"
	"connectrpc.com/connect"
)

// What the web screens of MetricsService need besides the catalogue
// (ADR 0036): sources, the chats they read, the chart, the tile order and
// analyses.

// maxMessageReads bounds GetMetricMessageReads.
const maxMessageReads = 200

var (
	suggestionStatuses = map[string]appv1.MetricSuggestionStatus{
		"new": appv1.MetricSuggestionStatus_METRIC_SUGGESTION_STATUS_NEW, "watching": appv1.MetricSuggestionStatus_METRIC_SUGGESTION_STATUS_WATCHING,
		"dismissed": appv1.MetricSuggestionStatus_METRIC_SUGGESTION_STATUS_DISMISSED,
	}
	analysisKinds = map[string]appv1.MetricAnalysisKind{
		"week": appv1.MetricAnalysisKind_METRIC_ANALYSIS_KIND_WEEK, "month": appv1.MetricAnalysisKind_METRIC_ANALYSIS_KIND_MONTH,
	}
)

func (s *metricsService) SetMetricSourcePaused(ctx context.Context, req *connect.Request[appv1.SetMetricSourcePausedRequest]) (*connect.Response[appv1.SetMetricSourcePausedResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.SetMetricSourcePausedRequest) (*appv1.SetMetricSourcePausedResponse, error) {
		src, err := s.metrics.SetSourcePaused(ctx, userID, msg.GetSourceId(), msg.GetPaused())
		if err != nil {
			return nil, err
		}
		return &appv1.SetMetricSourcePausedResponse{Source: metricSourcePB(src)}, nil
	})
}

func (s *metricsService) DeleteMetricSource(ctx context.Context, req *connect.Request[appv1.DeleteMetricSourceRequest]) (*connect.Response[appv1.DeleteMetricSourceResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.DeleteMetricSourceRequest) (*appv1.DeleteMetricSourceResponse, error) {
		if err := s.metrics.DeleteSource(ctx, userID, msg.GetSourceId()); err != nil {
			return nil, err
		}
		return &appv1.DeleteMetricSourceResponse{}, nil
	})
}

func (s *metricsService) ListMetricSourceChats(ctx context.Context, req *connect.Request[appv1.ListMetricSourceChatsRequest]) (*connect.Response[appv1.ListMetricSourceChatsResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, _ *appv1.ListMetricSourceChatsRequest) (*appv1.ListMetricSourceChatsResponse, error) {
		list, err := s.metrics.ListSourceChats(ctx, userID)
		if err != nil {
			return nil, err
		}
		out := &appv1.ListMetricSourceChatsResponse{Chats: make([]*appv1.MetricSourceChat, 0, len(list))}
		for _, c := range list {
			out.Chats = append(out.Chats, &appv1.MetricSourceChat{ChatId: c.ChatID, SourceId: c.SourceID, BoardId: c.BoardID,
				SourceName: c.SourceName, BoardName: c.BoardName, Paused: c.Paused})
		}
		return out, nil
	})
}

func (s *metricsService) GetMetricMessageReads(ctx context.Context, req *connect.Request[appv1.GetMetricMessageReadsRequest]) (*connect.Response[appv1.GetMetricMessageReadsResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.GetMetricMessageReadsRequest) (*appv1.GetMetricMessageReadsResponse, error) {
		if len(msg.GetSeqs()) > maxMessageReads {
			return nil, fmt.Errorf("%w: at most %d messages", metrics.ErrInvalid, maxMessageReads)
		}
		reads, err := s.metrics.MetricReads(ctx, userID, map[int64][]int64{msg.GetChatId(): msg.GetSeqs()})
		if err != nil {
			return nil, err
		}
		out := &appv1.GetMetricMessageReadsResponse{}
		for _, seq := range msg.GetSeqs() {
			if r, ok := reads[chat.MessageKey{ChatID: msg.GetChatId(), Seq: seq}]; ok {
				out.Reads = append(out.Reads, &appv1.MetricMessageRead{Seq: seq, Read: r})
			}
		}
		return out, nil
	})
}

func seriesPointsPB(list []metrics.SeriesPoint, point bool) []*appv1.MetricSeriesPoint {
	out := make([]*appv1.MetricSeriesPoint, 0, len(list))
	for _, p := range list {
		sp := &appv1.MetricSeriesPoint{PeriodStart: p.Start.In(saigon).Format(time.DateOnly), Value: p.Value}
		if point {
			sp.PointAt = p.Start.Unix()
		}
		out = append(out, sp)
	}
	return out
}

func (s *metricsService) GetMetricSeries(ctx context.Context, req *connect.Request[appv1.GetMetricSeriesRequest]) (*connect.Response[appv1.GetMetricSeriesResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.GetMetricSeriesRequest) (*appv1.GetMetricSeriesResponse, error) {
		at, err := parseDate(msg.GetDate())
		if err != nil {
			return nil, err
		}
		if !at.IsZero() {
			at = at.Add(12 * time.Hour)
		}
		series, err := s.metrics.GetSeries(ctx, userID, msg.GetMetricId(), nameOf(metricPeriods, msg.GetView()), at)
		if err != nil {
			return nil, err
		}
		point := series.Metric.Period == "point"
		return &appv1.GetMetricSeriesResponse{
			Period: metricPeriods[series.Period], PeriodStart: series.Start.In(saigon).Format(time.DateOnly),
			PreviousStart: series.PreviousStart.In(saigon).Format(time.DateOnly),
			Current:       seriesPointsPB(series.Current, point), Previous: seriesPointsPB(series.Previous, point),
		}, nil
	})
}

func (s *metricsService) ReorderBoardMetrics(ctx context.Context, req *connect.Request[appv1.ReorderBoardMetricsRequest]) (*connect.Response[appv1.ReorderBoardMetricsResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.ReorderBoardMetricsRequest) (*appv1.ReorderBoardMetricsResponse, error) {
		list, err := s.metrics.ReorderMetrics(ctx, userID, msg.GetBoardId(), msg.GetMetricIds())
		if err != nil {
			return nil, err
		}
		out := &appv1.ReorderBoardMetricsResponse{Metrics: make([]*appv1.BoardMetric, 0, len(list))}
		for _, m := range list {
			out.Metrics = append(out.Metrics, boardMetricPB(m))
		}
		return out, nil
	})
}

func suggestionPB(sg metrics.Suggestion) *appv1.MetricSuggestion {
	return &appv1.MetricSuggestion{Id: sg.ID, Text: sg.Text, Status: suggestionStatuses[sg.Status], StatusAt: sg.StatusAt.Unix()}
}

func (s *metricsService) ListMetricAnalyses(ctx context.Context, req *connect.Request[appv1.ListMetricAnalysesRequest]) (*connect.Response[appv1.ListMetricAnalysesResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.ListMetricAnalysesRequest) (*appv1.ListMetricAnalysesResponse, error) {
		list, err := s.metrics.ListAnalyses(ctx, userID, msg.GetBoardId(), nameOf(analysisKinds, msg.GetKind()))
		if err != nil {
			return nil, err
		}
		out := &appv1.ListMetricAnalysesResponse{Analyses: make([]*appv1.MetricAnalysis, 0, len(list))}
		for _, a := range list {
			pb := &appv1.MetricAnalysis{Id: a.ID, Kind: analysisKinds[a.Kind], PeriodStart: a.PeriodStart.In(saigon).Format(time.DateOnly),
				KbDocumentId: a.KBDocumentID, SourcesUsed: a.SourcesUsed, CreatedAt: a.CreatedAt.Unix(), NeedsReview: a.NeedsReview}
			for _, sg := range a.Suggestions {
				pb.Suggestions = append(pb.Suggestions, suggestionPB(sg))
			}
			out.Analyses = append(out.Analyses, pb)
		}
		return out, nil
	})
}

func (s *metricsService) SetMetricSuggestionStatus(ctx context.Context, req *connect.Request[appv1.SetMetricSuggestionStatusRequest]) (*connect.Response[appv1.SetMetricSuggestionStatusResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.SetMetricSuggestionStatusRequest) (*appv1.SetMetricSuggestionStatusResponse, error) {
		sg, err := s.metrics.SetSuggestionStatus(ctx, userID, msg.GetSuggestionId(), nameOf(suggestionStatuses, msg.GetStatus()))
		if err != nil {
			return nil, err
		}
		return &appv1.SetMetricSuggestionStatusResponse{Suggestion: suggestionPB(sg)}, nil
	})
}

func (s *metricsService) RequestMetricAnalysis(ctx context.Context, req *connect.Request[appv1.RequestMetricAnalysisRequest]) (*connect.Response[appv1.RequestMetricAnalysisResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.RequestMetricAnalysisRequest) (*appv1.RequestMetricAnalysisResponse, error) {
		set, err := s.metrics.RequestAnalysis(ctx, userID, msg.GetBoardId())
		if err != nil {
			return nil, err
		}
		return &appv1.RequestMetricAnalysisResponse{Settings: boardSettingsPB(set)}, nil
	})
}
