package rpc

import (
	"context"
	"fmt"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/metrics"
	"connectrpc.com/connect"
)

// The metrics catalogue, values and alerts of MetricsService (ADR 0036).

var (
	metricPeriods = map[string]appv1.MetricPeriod{
		"day": appv1.MetricPeriod_METRIC_PERIOD_DAY, "week": appv1.MetricPeriod_METRIC_PERIOD_WEEK,
		"month": appv1.MetricPeriod_METRIC_PERIOD_MONTH, "quarter": appv1.MetricPeriod_METRIC_PERIOD_QUARTER,
		"point": appv1.MetricPeriod_METRIC_PERIOD_POINT,
	}
	metricAggregates = map[string]appv1.MetricAggregate{
		"sum": appv1.MetricAggregate_METRIC_AGGREGATE_SUM, "last": appv1.MetricAggregate_METRIC_AGGREGATE_LAST,
	}
	metricConflictRules = map[string]appv1.MetricConflictRule{
		"latest": appv1.MetricConflictRule_METRIC_CONFLICT_RULE_LATEST, "prefer_source": appv1.MetricConflictRule_METRIC_CONFLICT_RULE_PREFER_SOURCE,
	}
	metricAlertKinds = map[string]appv1.MetricAlertKind{
		metrics.AlertSilence: appv1.MetricAlertKind_METRIC_ALERT_KIND_SILENCE, metrics.AlertSwing: appv1.MetricAlertKind_METRIC_ALERT_KIND_SWING,
		metrics.AlertTemplateError: appv1.MetricAlertKind_METRIC_ALERT_KIND_TEMPLATE_ERROR,
	}
)

// nameOf returns the key of value in m; "" (the package default) for an
// unspecified or unknown value, which package metrics then refuses or
// defaults.
func nameOf[V comparable](m map[string]V, value V) string {
	for k, v := range m {
		if v == value {
			return k
		}
	}
	return ""
}

func metricSettingsPB(m metrics.Metric) *appv1.MetricSettings {
	return &appv1.MetricSettings{
		Name: m.Name, Unit: m.Unit, Period: metricPeriods[m.Period], Aggregate: metricAggregates[m.Aggregate],
		ConflictRule: metricConflictRules[m.ConflictRule], PreferredSourceId: m.PreferredSourceID, Target: m.Target,
		ConflictThreshold: m.ConflictThreshold, SwingThreshold: m.SwingThreshold, Pinned: m.Pinned, Sort: m.Sort,
	}
}

func boardMetricPB(m metrics.Metric) *appv1.BoardMetric {
	out := &appv1.BoardMetric{Id: m.ID, BoardId: m.BoardID, Settings: metricSettingsPB(m)}
	for _, b := range m.Bindings {
		out.Bindings = append(out.Bindings, &appv1.MetricBinding{SourceId: b.SourceID, TemplateId: b.TemplateID, FieldKey: b.FieldKey})
	}
	return out
}

func metricInput(in *appv1.MetricSettings) metrics.MetricInput {
	period := nameOf(metricPeriods, in.GetPeriod())
	return metrics.MetricInput{
		Name: in.GetName(), Unit: in.GetUnit(), Period: period, Aggregate: nameOf(metricAggregates, in.GetAggregate()),
		ConflictRule: nameOf(metricConflictRules, in.GetConflictRule()), PreferredSourceID: in.GetPreferredSourceId(),
		Target: in.GetTarget(), ConflictThreshold: in.GetConflictThreshold(), SwingThreshold: in.GetSwingThreshold(),
		Pinned: in.GetPinned(), Sort: in.GetSort(),
	}
}

func metricAlertPB(a metrics.Alert) *appv1.MetricAlert {
	out := &appv1.MetricAlert{Id: a.ID, BoardId: a.BoardID, Kind: metricAlertKinds[a.Kind], SourceId: a.SourceID, MetricId: a.MetricID,
		OpenedAt: a.OpenedAt.Unix(), ClosedAt: unixOrZero(derefTime(a.ClosedAt))}
	if a.PeriodStart != nil {
		out.PeriodStart = a.PeriodStart.Unix()
	}
	return out
}

func metricChangePB(c metrics.Change) *appv1.MetricChange {
	return &appv1.MetricChange{Available: c.Available, IsNew: c.New, Percent: c.Percent}
}

// saigon is the time zone of the dates metric boards take and give.
var saigon = time.FixedZone("ICT", 7*60*60)

// parseDate reads YYYY-MM-DD in Asia/Saigon; empty gives the zero time.
func parseDate(s string) (time.Time, error) {
	if s == "" {
		return time.Time{}, nil
	}
	t, err := time.ParseInLocation(time.DateOnly, s, saigon)
	if err != nil {
		return time.Time{}, fmt.Errorf("%w: dates are YYYY-MM-DD", metrics.ErrInvalid)
	}
	return t, nil
}

func (s *metricsService) ListBoardMetrics(ctx context.Context, req *connect.Request[appv1.ListBoardMetricsRequest]) (*connect.Response[appv1.ListBoardMetricsResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.ListBoardMetricsRequest) (*appv1.ListBoardMetricsResponse, error) {
		list, err := s.metrics.ListMetrics(ctx, userID, msg.GetBoardId())
		if err != nil {
			return nil, err
		}
		out := &appv1.ListBoardMetricsResponse{Metrics: make([]*appv1.BoardMetric, 0, len(list))}
		for _, m := range list {
			out.Metrics = append(out.Metrics, boardMetricPB(m))
		}
		return out, nil
	})
}

func (s *metricsService) CreateBoardMetric(ctx context.Context, req *connect.Request[appv1.CreateBoardMetricRequest]) (*connect.Response[appv1.CreateBoardMetricResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.CreateBoardMetricRequest) (*appv1.CreateBoardMetricResponse, error) {
		m, err := s.metrics.CreateMetric(ctx, userID, msg.GetBoardId(), metricInput(msg.GetSettings()), msg.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.CreateBoardMetricResponse{Metric: boardMetricPB(m)}, nil
	})
}

func (s *metricsService) UpdateBoardMetric(ctx context.Context, req *connect.Request[appv1.UpdateBoardMetricRequest]) (*connect.Response[appv1.UpdateBoardMetricResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.UpdateBoardMetricRequest) (*appv1.UpdateBoardMetricResponse, error) {
		m, err := s.metrics.UpdateMetric(ctx, userID, msg.GetMetricId(), metricInput(msg.GetSettings()))
		if err != nil {
			return nil, err
		}
		return &appv1.UpdateBoardMetricResponse{Metric: boardMetricPB(m)}, nil
	})
}

func (s *metricsService) DeleteBoardMetric(ctx context.Context, req *connect.Request[appv1.DeleteBoardMetricRequest]) (*connect.Response[appv1.DeleteBoardMetricResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.DeleteBoardMetricRequest) (*appv1.DeleteBoardMetricResponse, error) {
		if err := s.metrics.DeleteMetric(ctx, userID, msg.GetMetricId()); err != nil {
			return nil, err
		}
		return &appv1.DeleteBoardMetricResponse{}, nil
	})
}

func (s *metricsService) SetMetricBinding(ctx context.Context, req *connect.Request[appv1.SetMetricBindingRequest]) (*connect.Response[appv1.SetMetricBindingResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.SetMetricBindingRequest) (*appv1.SetMetricBindingResponse, error) {
		b := msg.GetBinding()
		m, err := s.metrics.SetBinding(ctx, userID, msg.GetMetricId(),
			metrics.Binding{SourceID: b.GetSourceId(), TemplateID: b.GetTemplateId(), FieldKey: b.GetFieldKey()})
		if err != nil {
			return nil, err
		}
		return &appv1.SetMetricBindingResponse{Metric: boardMetricPB(m)}, nil
	})
}

func (s *metricsService) DeleteMetricBinding(ctx context.Context, req *connect.Request[appv1.DeleteMetricBindingRequest]) (*connect.Response[appv1.DeleteMetricBindingResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.DeleteMetricBindingRequest) (*appv1.DeleteMetricBindingResponse, error) {
		m, err := s.metrics.DeleteBinding(ctx, userID, msg.GetMetricId(), msg.GetSourceId())
		if err != nil {
			return nil, err
		}
		return &appv1.DeleteMetricBindingResponse{Metric: boardMetricPB(m)}, nil
	})
}

func (s *metricsService) GetMetricOverview(ctx context.Context, req *connect.Request[appv1.GetMetricOverviewRequest]) (*connect.Response[appv1.GetMetricOverviewResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.GetMetricOverviewRequest) (*appv1.GetMetricOverviewResponse, error) {
		at, err := parseDate(msg.GetDate())
		if err != nil {
			return nil, err
		}
		if !at.IsZero() {
			at = at.Add(12 * time.Hour)
		}
		ov, err := s.metrics.GetOverview(ctx, userID, msg.GetBoardId(), nameOf(metricPeriods, msg.GetView()), at)
		if err != nil {
			return nil, err
		}
		out := &appv1.GetMetricOverviewResponse{}
		for _, r := range ov.Rows {
			row := &appv1.MetricOverviewRow{
				Metric: boardMetricPB(r.Metric), Period: metricPeriods[r.Period], PeriodStart: r.Start.In(saigon).Format(time.DateOnly),
				Value: r.Value, Previous: metricChangePB(r.Previous), YearAgo: metricChangePB(r.YearAgo), YearToDate: r.YearToDate,
				Conflict: r.Conflict,
			}
			if r.TargetPercent != nil {
				row.HasTargetPercent, row.TargetPercent = true, *r.TargetPercent
			}
			for _, sv := range r.Sources {
				row.Sources = append(row.Sources, &appv1.MetricSourceValue{SourceId: sv.SourceID, Value: sv.Value})
			}
			out.Rows = append(out.Rows, row)
		}
		for _, a := range ov.Alerts {
			out.Alerts = append(out.Alerts, metricAlertPB(a))
		}
		return out, nil
	})
}

func metricPointPB(p metrics.Point) *appv1.MetricPoint {
	return &appv1.MetricPoint{Id: p.ID, MetricId: p.MetricID, SourceId: p.SourceID, RawItemId: p.RawItemID, PeriodStart: p.PeriodStart.Unix(),
		Value: p.Value, Manual: p.Manual, OriginDeleted: p.OriginDeleted, Conflict: p.Conflict, ReadAt: p.ReadAt.Unix(), ChatId: p.ChatID, Seq: p.Seq}
}

func (s *metricsService) ListMetricPoints(ctx context.Context, req *connect.Request[appv1.ListMetricPointsRequest]) (*connect.Response[appv1.ListMetricPointsResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.ListMetricPointsRequest) (*appv1.ListMetricPointsResponse, error) {
		from, err := parseDate(msg.GetFromDate())
		if err != nil {
			return nil, err
		}
		to, err := parseDate(msg.GetToDate())
		if err != nil {
			return nil, err
		}
		list, more, err := s.metrics.ListPoints(ctx, userID, metrics.PointFilter{
			BoardID: msg.GetBoardId(), MetricID: msg.GetMetricId(), SourceID: msg.GetSourceId(), From: from, To: to,
			ConflictsOnly: msg.GetConflictsOnly(), ManualOnly: msg.GetManualOnly(), Limit: int(msg.GetLimit()), BeforeID: msg.GetBeforeId(),
		})
		if err != nil {
			return nil, err
		}
		out := &appv1.ListMetricPointsResponse{HasMore: more, Points: make([]*appv1.MetricPoint, 0, len(list))}
		for _, p := range list {
			out.Points = append(out.Points, metricPointPB(p))
		}
		return out, nil
	})
}

func (s *metricsService) SetMetricPoint(ctx context.Context, req *connect.Request[appv1.SetMetricPointRequest]) (*connect.Response[appv1.SetMetricPointResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.SetMetricPointRequest) (*appv1.SetMetricPointResponse, error) {
		day, err := parseDate(msg.GetDate())
		if err != nil {
			return nil, err
		}
		if day.IsZero() {
			return nil, fmt.Errorf("%w: a date is required", metrics.ErrInvalid)
		}
		p, err := s.metrics.SetPoint(ctx, userID, msg.GetMetricId(), msg.GetSourceId(), day, msg.GetValue())
		if err != nil {
			return nil, err
		}
		return &appv1.SetMetricPointResponse{Point: metricPointPB(p)}, nil
	})
}

func (s *metricsService) ListMetricPointEdits(ctx context.Context, req *connect.Request[appv1.ListMetricPointEditsRequest]) (*connect.Response[appv1.ListMetricPointEditsResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.ListMetricPointEditsRequest) (*appv1.ListMetricPointEditsResponse, error) {
		list, err := s.metrics.ListPointEdits(ctx, userID, msg.GetPointId())
		if err != nil {
			return nil, err
		}
		out := &appv1.ListMetricPointEditsResponse{Edits: make([]*appv1.MetricPointEdit, 0, len(list))}
		for _, e := range list {
			out.Edits = append(out.Edits, &appv1.MetricPointEdit{OldValue: e.OldValue, NewValue: e.NewValue, At: e.At.Unix(),
				EditedByUserId: e.ByUser, EditedBySourceId: e.BySource})
		}
		return out, nil
	})
}

func (s *metricsService) ListMetricAlerts(ctx context.Context, req *connect.Request[appv1.ListMetricAlertsRequest]) (*connect.Response[appv1.ListMetricAlertsResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.ListMetricAlertsRequest) (*appv1.ListMetricAlertsResponse, error) {
		list, err := s.metrics.ListAlerts(ctx, userID, msg.GetBoardId(), msg.GetIncludeClosed())
		if err != nil {
			return nil, err
		}
		out := &appv1.ListMetricAlertsResponse{Alerts: make([]*appv1.MetricAlert, 0, len(list))}
		for _, a := range list {
			out.Alerts = append(out.Alerts, metricAlertPB(a))
		}
		return out, nil
	})
}

func (s *metricsService) GetMetricBoardSettings(ctx context.Context, req *connect.Request[appv1.GetMetricBoardSettingsRequest]) (*connect.Response[appv1.GetMetricBoardSettingsResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.GetMetricBoardSettingsRequest) (*appv1.GetMetricBoardSettingsResponse, error) {
		set, err := s.metrics.GetBoardSettings(ctx, userID, msg.GetBoardId())
		if err != nil {
			return nil, err
		}
		return &appv1.GetMetricBoardSettingsResponse{Settings: boardSettingsPB(set)}, nil
	})
}

func (s *metricsService) UpdateMetricBoardSettings(ctx context.Context, req *connect.Request[appv1.UpdateMetricBoardSettingsRequest]) (*connect.Response[appv1.UpdateMetricBoardSettingsResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.UpdateMetricBoardSettingsRequest) (*appv1.UpdateMetricBoardSettingsResponse, error) {
		in := msg.GetSettings()
		set, err := s.metrics.SetBoardSettings(ctx, userID, msg.GetBoardId(), metrics.BoardSettings{
			AlertPush: in.GetAlertPush(), SilenceAlerts: in.GetSilenceAlerts(), AnalysisWeekly: in.GetAnalysisWeekly(),
			AnalysisMonthly: in.GetAnalysisMonthly(), AnalysisToChat: in.GetAnalysisToChat(), Paused: in.GetPaused(),
		})
		if err != nil {
			return nil, err
		}
		return &appv1.UpdateMetricBoardSettingsResponse{Settings: boardSettingsPB(set)}, nil
	})
}

func boardSettingsPB(set metrics.BoardSettings) *appv1.MetricBoardSettings {
	return &appv1.MetricBoardSettings{
		AlertPush: set.AlertPush, SilenceAlerts: set.SilenceAlerts, AnalysisWeekly: set.AnalysisWeekly, AnalysisMonthly: set.AnalysisMonthly,
		AnalysisToChat: set.AnalysisToChat, Paused: set.Paused, AnalysisRequestedAt: unixOrZero(derefTime(set.AnalysisRequestedAt)),
	}
}
