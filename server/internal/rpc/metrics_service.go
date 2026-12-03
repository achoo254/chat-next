package rpc

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/gen/app/v1/appv1connect"
	"app.local/server/internal/metrics"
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
