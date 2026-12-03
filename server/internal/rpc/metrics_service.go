package rpc

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/gen/app/v1/appv1connect"
	"app.local/server/internal/metrics"
	"app.local/server/internal/metrics/reader"
	"connectrpc.com/connect"
)

// metricsService implements MetricsService on package metrics (ADR 0036).
// metrics is nil when METRICS_ENABLED is off; then, and for every account
// not in METRICS_OWNER_IDS, each call but GetMetricsStatus answers
// failed_precondition metrics_disabled.
type metricsService struct {
	appv1connect.UnimplementedMetricsServiceHandler
	metrics *metrics.Service
	logger  *slog.Logger
}

var errMetricsDisabled = connect.NewError(connect.CodeFailedPrecondition, errors.New("metrics_disabled: metric boards are not turned on"))

// metricsErrorCodes are the client errors of package metrics.
var metricsErrorCodes = []struct {
	err  error
	code connect.Code
	word string
}{
	{metrics.ErrNotFound, connect.CodeNotFound, "metrics_not_found"},
	{metrics.ErrOpReused, connect.CodeInvalidArgument, "metrics_op_reused"},
	{metrics.ErrInvalid, connect.CodeInvalidArgument, "metrics_invalid"},
	{metrics.ErrLimit, connect.CodeResourceExhausted, "metrics_limit"},
}

// metricsError maps an error of package metrics to a Connect error whose
// message starts with its code word; anything else passes through (an
// internal error).
func metricsError(err error) error {
	if errors.Is(err, metrics.ErrDisabled) {
		return errMetricsDisabled
	}
	for _, c := range metricsErrorCodes {
		if errors.Is(err, c.err) {
			return connect.NewError(c.code, fmt.Errorf("%s: %w", c.word, err))
		}
	}
	return err
}

// metricsCall runs fn for the signed-in user when metric boards are open to
// them; package metrics checks the gate and the owner again on every call.
func metricsCall[Req, Resp any](ctx context.Context, s *metricsService, req *connect.Request[Req],
	fn func(userID int64, msg *Req) (*Resp, error),
) (*connect.Response[Resp], error) {
	sess, err := mustSession(ctx)
	if err != nil {
		return nil, err
	}
	if !s.metrics.Enabled(sess.UserID) {
		return nil, errMetricsDisabled
	}
	resp, err := fn(sess.UserID, req.Msg)
	if err != nil {
		return nil, fail(ctx, s.logger, req.Spec().Procedure, metricsError(err))
	}
	return connect.NewResponse(resp), nil
}

func metricBoardPB(b metrics.Board) *appv1.MetricBoard {
	return &appv1.MetricBoard{Id: b.ID, Name: b.Name, Paused: b.Paused, CreatedAt: b.CreatedAt.Unix()}
}

func (s *metricsService) GetMetricsStatus(ctx context.Context, _ *connect.Request[appv1.GetMetricsStatusRequest]) (*connect.Response[appv1.GetMetricsStatusResponse], error) {
	sess, err := mustSession(ctx)
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&appv1.GetMetricsStatusResponse{Enabled: s.metrics.Enabled(sess.UserID)}), nil
}

func (s *metricsService) ListMetricBoards(ctx context.Context, req *connect.Request[appv1.ListMetricBoardsRequest]) (*connect.Response[appv1.ListMetricBoardsResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, _ *appv1.ListMetricBoardsRequest) (*appv1.ListMetricBoardsResponse, error) {
		boards, err := s.metrics.ListBoards(ctx, userID)
		if err != nil {
			return nil, err
		}
		out := &appv1.ListMetricBoardsResponse{Boards: make([]*appv1.MetricBoard, 0, len(boards))}
		for _, b := range boards {
			out.Boards = append(out.Boards, metricBoardPB(b))
		}
		return out, nil
	})
}

func (s *metricsService) CreateMetricBoard(ctx context.Context, req *connect.Request[appv1.CreateMetricBoardRequest]) (*connect.Response[appv1.CreateMetricBoardResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.CreateMetricBoardRequest) (*appv1.CreateMetricBoardResponse, error) {
		b, err := s.metrics.CreateBoard(ctx, userID, msg.GetName(), msg.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.CreateMetricBoardResponse{Board: metricBoardPB(b)}, nil
	})
}

func (s *metricsService) RenameMetricBoard(ctx context.Context, req *connect.Request[appv1.RenameMetricBoardRequest]) (*connect.Response[appv1.RenameMetricBoardResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.RenameMetricBoardRequest) (*appv1.RenameMetricBoardResponse, error) {
		b, err := s.metrics.RenameBoard(ctx, userID, msg.GetBoardId(), msg.GetName())
		if err != nil {
			return nil, err
		}
		return &appv1.RenameMetricBoardResponse{Board: metricBoardPB(b)}, nil
	})
}

func (s *metricsService) DeleteMetricBoard(ctx context.Context, req *connect.Request[appv1.DeleteMetricBoardRequest]) (*connect.Response[appv1.DeleteMetricBoardResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.DeleteMetricBoardRequest) (*appv1.DeleteMetricBoardResponse, error) {
		if err := s.metrics.DeleteBoard(ctx, userID, msg.GetBoardId()); err != nil {
			return nil, err
		}
		return &appv1.DeleteMetricBoardResponse{}, nil
	})
}

var (
	sourceKinds = map[string]appv1.MetricSourceKind{
		"chat": appv1.MetricSourceKind_METRIC_SOURCE_KIND_CHAT, "file": appv1.MetricSourceKind_METRIC_SOURCE_KIND_FILE,
		"webhook": appv1.MetricSourceKind_METRIC_SOURCE_KIND_WEBHOOK, "manual": appv1.MetricSourceKind_METRIC_SOURCE_KIND_MANUAL,
	}
	sourceStatuses = map[string]appv1.MetricSourceStatus{
		"ok": appv1.MetricSourceStatus_METRIC_SOURCE_STATUS_OK, "error": appv1.MetricSourceStatus_METRIC_SOURCE_STATUS_ERROR,
		"silent": appv1.MetricSourceStatus_METRIC_SOURCE_STATUS_SILENT,
	}
	filterModes = map[string]appv1.MetricChatFilterMode{
		metrics.FilterBots: appv1.MetricChatFilterMode_METRIC_CHAT_FILTER_MODE_BOTS, metrics.FilterSenders: appv1.MetricChatFilterMode_METRIC_CHAT_FILTER_MODE_SENDERS,
		metrics.FilterKeyword: appv1.MetricChatFilterMode_METRIC_CHAT_FILTER_MODE_KEYWORD,
	}
	rawItemStatuses = map[string]appv1.MetricRawItemStatus{
		"read": appv1.MetricRawItemStatus_METRIC_RAW_ITEM_STATUS_READ, "unmatched": appv1.MetricRawItemStatus_METRIC_RAW_ITEM_STATUS_UNMATCHED,
		"ignored": appv1.MetricRawItemStatus_METRIC_RAW_ITEM_STATUS_IGNORED, "duplicate": appv1.MetricRawItemStatus_METRIC_RAW_ITEM_STATUS_DUPLICATE,
	}
)

func derefTime(t *time.Time) time.Time {
	if t == nil {
		return time.Time{}
	}
	return *t
}

func metricSourcePB(src metrics.Source) *appv1.MetricSource {
	out := &appv1.MetricSource{
		Id: src.ID, BoardId: src.BoardID, Kind: sourceKinds[src.Kind], Name: src.Name, Status: sourceStatuses[src.Status],
		Error: src.Error, Paused: src.Paused, LastItemAt: unixOrZero(derefTime(src.LastItemAt)),
	}
	out.SilenceDays = int32(src.SilenceDays)
	switch src.Kind {
	case "chat":
		out.Config = &appv1.MetricSource_Chat{Chat: &appv1.MetricChatSource{
			ChatId: src.ChatID, BackfillDays: int32(src.BackfillDays),
			Filter: &appv1.MetricChatFilter{Mode: filterModes[src.Filter.Mode], SenderIds: src.Filter.SenderIDs, Keyword: src.Filter.Keyword},
		}}
	case "file":
		out.Config = &appv1.MetricSource_File{File: &appv1.MetricFileSource{ReadOnNew: src.ReadOnNew}}
	case "webhook":
		out.Config = &appv1.MetricSource_Webhook{Webhook: &appv1.MetricWebhookSource{RotatedAt: unixOrZero(derefTime(src.WebhookRotatedAt))}}
	case "manual":
		out.Config = &appv1.MetricSource_Manual{Manual: &appv1.MetricManualSource{}}
	}
	return out
}

func metricTemplatePB(t metrics.TemplateInfo) *appv1.MetricTemplate {
	out := &appv1.MetricTemplate{Id: t.ID, SourceId: t.SourceID, Version: t.Version, CreatedAt: t.CreatedAt.Unix(), Kind: templateKinds[t.Kind]}
	if t.Sheet != nil {
		out.Sheet = sheetTemplatePB(*t.Sheet)
	}
	for _, f := range t.Template.Fields {
		out.Fields = append(out.Fields, &appv1.MetricTemplateField{
			Key: f.Key, Anchor: f.Anchor, Block: f.Block, Index: int32(f.Index), Unit: f.Unit, Required: f.Required,
		})
	}
	return out
}

func readerMarks(in []*appv1.MetricMark) []reader.Mark {
	out := make([]reader.Mark, 0, len(in))
	for _, m := range in {
		out = append(out, reader.Mark{Key: m.GetKey(), Start: int(m.GetStart()), End: int(m.GetEnd())})
	}
	return out
}

func (s *metricsService) ListMetricSources(ctx context.Context, req *connect.Request[appv1.ListMetricSourcesRequest]) (*connect.Response[appv1.ListMetricSourcesResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.ListMetricSourcesRequest) (*appv1.ListMetricSourcesResponse, error) {
		list, err := s.metrics.ListSources(ctx, userID, msg.GetBoardId())
		if err != nil {
			return nil, err
		}
		counts, err := s.metrics.SourceCounts(ctx, userID, msg.GetBoardId())
		if err != nil {
			return nil, err
		}
		out := &appv1.ListMetricSourcesResponse{Sources: make([]*appv1.MetricSource, 0, len(list))}
		for _, src := range list {
			pb := metricSourcePB(src)
			c := counts[src.ID]
			pb.TemplateCount, pb.MetricCount, pb.UnmatchedCount = c.Templates, c.Metrics, c.Unmatched
			out.Sources = append(out.Sources, pb)
		}
		return out, nil
	})
}

// chatFilterModes maps the wire filter modes; unspecified is bots.
var chatFilterModes = map[appv1.MetricChatFilterMode]string{
	appv1.MetricChatFilterMode_METRIC_CHAT_FILTER_MODE_UNSPECIFIED: metrics.FilterBots,
	appv1.MetricChatFilterMode_METRIC_CHAT_FILTER_MODE_BOTS:        metrics.FilterBots,
	appv1.MetricChatFilterMode_METRIC_CHAT_FILTER_MODE_SENDERS:     metrics.FilterSenders,
	appv1.MetricChatFilterMode_METRIC_CHAT_FILTER_MODE_KEYWORD:     metrics.FilterKeyword,
}

func (s *metricsService) CreateMetricSource(ctx context.Context, req *connect.Request[appv1.CreateMetricSourceRequest]) (*connect.Response[appv1.CreateMetricSourceResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.CreateMetricSourceRequest) (*appv1.CreateMetricSourceResponse, error) {
		chatCfg := msg.GetChat()
		if chatCfg == nil {
			return s.createOtherSource(ctx, userID, msg)
		}
		mode, ok := chatFilterModes[chatCfg.GetFilter().GetMode()]
		if !ok {
			return nil, fmt.Errorf("%w: unknown filter mode", metrics.ErrInvalid)
		}
		src, err := s.metrics.CreateChatSource(ctx, userID, metrics.NewChatSource{
			BoardID: msg.GetBoardId(), Name: msg.GetName(), ChatID: chatCfg.GetChatId(), BackfillDays: int(chatCfg.GetBackfillDays()),
			Filter: metrics.ChatFilter{Mode: mode, SenderIDs: chatCfg.GetFilter().GetSenderIds(), Keyword: chatCfg.GetFilter().GetKeyword()},
		}, msg.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.CreateMetricSourceResponse{Source: metricSourcePB(src)}, nil
	})
}

func (s *metricsService) ListMetricTemplates(ctx context.Context, req *connect.Request[appv1.ListMetricTemplatesRequest]) (*connect.Response[appv1.ListMetricTemplatesResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.ListMetricTemplatesRequest) (*appv1.ListMetricTemplatesResponse, error) {
		list, err := s.metrics.ListTemplates(ctx, userID, msg.GetSourceId())
		if err != nil {
			return nil, err
		}
		out := &appv1.ListMetricTemplatesResponse{Templates: make([]*appv1.MetricTemplate, 0, len(list))}
		for _, t := range list {
			out.Templates = append(out.Templates, metricTemplatePB(t))
		}
		return out, nil
	})
}

func (s *metricsService) CreateMetricTemplate(ctx context.Context, req *connect.Request[appv1.CreateMetricTemplateRequest]) (*connect.Response[appv1.CreateMetricTemplateResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.CreateMetricTemplateRequest) (*appv1.CreateMetricTemplateResponse, error) {
		t, err := s.metrics.CreateTemplate(ctx, userID, msg.GetSourceId(), msg.GetSeq(), readerMarks(msg.GetMarks()), msg.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.CreateMetricTemplateResponse{Template: metricTemplatePB(t)}, nil
	})
}

func (s *metricsService) PreviewMetricTemplate(ctx context.Context, req *connect.Request[appv1.PreviewMetricTemplateRequest]) (*connect.Response[appv1.PreviewMetricTemplateResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.PreviewMetricTemplateRequest) (*appv1.PreviewMetricTemplateResponse, error) {
		res, err := s.metrics.Preview(ctx, userID, msg.GetSourceId(), msg.GetSeq(), msg.GetTemplateId(), readerMarks(msg.GetMarks()))
		if err != nil {
			return nil, err
		}
		out := &appv1.PreviewMetricTemplateResponse{Status: rawItemStatuses[res.Status], MissingAnchors: res.Missing}
		for _, v := range res.Values {
			pv := &appv1.MetricPreviewValue{Key: v.Key, Value: v.Value, Unit: v.Unit}
			if v.Period != nil {
				pv.HeadingPeriodStart = fmt.Sprintf("%04d-%02d-%02d", v.Period.Year, v.Period.Month, v.Period.Day)
			}
			out.Values = append(out.Values, pv)
		}
		return out, nil
	})
}

// rawItemStatusNames maps the wire statuses to package metrics'; unspecified
// lists every status.
var rawItemStatusNames = map[appv1.MetricRawItemStatus]string{
	appv1.MetricRawItemStatus_METRIC_RAW_ITEM_STATUS_UNSPECIFIED: "",
	appv1.MetricRawItemStatus_METRIC_RAW_ITEM_STATUS_READ:        "read",
	appv1.MetricRawItemStatus_METRIC_RAW_ITEM_STATUS_UNMATCHED:   "unmatched",
	appv1.MetricRawItemStatus_METRIC_RAW_ITEM_STATUS_IGNORED:     "ignored",
	appv1.MetricRawItemStatus_METRIC_RAW_ITEM_STATUS_DUPLICATE:   "duplicate",
}

func (s *metricsService) ListMetricRawItems(ctx context.Context, req *connect.Request[appv1.ListMetricRawItemsRequest]) (*connect.Response[appv1.ListMetricRawItemsResponse], error) {
	return metricsCall(ctx, s, req, func(userID int64, msg *appv1.ListMetricRawItemsRequest) (*appv1.ListMetricRawItemsResponse, error) {
		status, ok := rawItemStatusNames[msg.GetStatus()]
		if !ok {
			return nil, fmt.Errorf("%w: unknown status", metrics.ErrInvalid)
		}
		items, more, err := s.metrics.ListRawItems(ctx, userID, msg.GetSourceId(), status, int(msg.GetLimit()), msg.GetBeforeId())
		if err != nil {
			return nil, err
		}
		out := &appv1.ListMetricRawItemsResponse{HasMore: more, Items: make([]*appv1.MetricRawItem, 0, len(items))}
		for _, it := range items {
			out.Items = append(out.Items, &appv1.MetricRawItem{
				Id: it.ID, ChatId: it.ChatID, Seq: it.Seq, ReceivedAt: it.ReceivedAt.Unix(), Status: rawItemStatuses[it.Status],
				Error: it.Error, MissingAnchors: it.Missing, OriginDeleted: it.OriginDeleted, Points: it.Points,
			})
		}
		return out, nil
	})
}
