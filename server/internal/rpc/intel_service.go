package rpc

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/gen/app/v1/appv1connect"
	"app.local/server/internal/intel"
	"connectrpc.com/connect"
)

// intelService implements IntelService on package intel (ADR 0040). intel
// is nil when INTEL_ENABLED is off; then, and for every account not in
// INTEL_OWNER_IDS, each call but GetIntelStatus answers failed_precondition
// intel_disabled.
type intelService struct {
	appv1connect.UnimplementedIntelServiceHandler
	intel  *intel.Service
	logger *slog.Logger
}

var errIntelDisabled = connect.NewError(connect.CodeFailedPrecondition, errors.New("intel_disabled: security news is not turned on"))

// IntelError maps an error of package intel to a Connect error whose
// message starts with its code word; anything else passes through (an
// internal error). The MCP tools use it too.
func IntelError(err error) error {
	switch {
	case errors.Is(err, intel.ErrDisabled):
		return errIntelDisabled
	case errors.Is(err, intel.ErrNotFound):
		return connect.NewError(connect.CodeNotFound, fmt.Errorf("intel_not_found: %w", err))
	case errors.Is(err, intel.ErrInvalid):
		return connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("intel_invalid: %w", err))
	}
	return err
}

// intelCall runs fn for the signed-in user when security news is open to
// them; package intel checks the gate and the owner again on every call.
func intelCall[Req, Resp any](ctx context.Context, s *intelService, req *connect.Request[Req],
	fn func(userID int64, msg *Req) (*Resp, error),
) (*connect.Response[Resp], error) {
	sess, err := mustSession(ctx)
	if err != nil {
		return nil, err
	}
	if !s.intel.Enabled(sess.UserID) {
		return nil, errIntelDisabled
	}
	resp, err := fn(sess.UserID, req.Msg)
	if err != nil {
		return nil, fail(ctx, s.logger, req.Spec().Procedure, IntelError(err))
	}
	return connect.NewResponse(resp), nil
}

var (
	intelBands = map[string]appv1.IntelBand{intel.BandHot: appv1.IntelBand_INTEL_BAND_HOT, intel.BandDigest: appv1.IntelBand_INTEL_BAND_DIGEST}
	intelCats  = map[string]appv1.IntelCategory{
		intel.CategoryOwn: appv1.IntelCategory_INTEL_CATEGORY_OWN, intel.CategoryTrend: appv1.IntelCategory_INTEL_CATEGORY_TREND,
	}
	intelTrusts = map[string]appv1.IntelTrust{
		intel.TrustUnproven: appv1.IntelTrust_INTEL_TRUST_UNVERIFIED, intel.TrustSourced: appv1.IntelTrust_INTEL_TRUST_SOURCED,
	}
)

// intelBandName is the band of a request; UNSPECIFIED is any, an unknown
// value is invalid.
func intelBandName(b appv1.IntelBand) (string, error) {
	switch b {
	case appv1.IntelBand_INTEL_BAND_UNSPECIFIED:
		return "", nil
	case appv1.IntelBand_INTEL_BAND_HOT:
		return intel.BandHot, nil
	case appv1.IntelBand_INTEL_BAND_DIGEST:
		return intel.BandDigest, nil
	}
	return "", fmt.Errorf("%w: unknown band", intel.ErrInvalid)
}

func intelItemPB(it intel.Item) *appv1.IntelItem {
	out := &appv1.IntelItem{
		Id: it.ID, Band: intelBands[it.Band], Category: intelCats[it.Category], Trust: intelTrusts[it.Trust], Score: int32(it.Score),
		Text: it.Text, Unreadable: it.Unreadable, Cves: it.CVEs, Entities: it.Entities, LinkHosts: it.LinkHosts,
		ChatCount: int32(it.ChatCount), FirstSeenAt: it.FirstSeenAt.Unix(), LastSeenAt: it.LastSeenAt.Unix(),
	}
	if it.ReadAt != nil {
		out.ReadAt = it.ReadAt.Unix()
	}
	return out
}

func (s *intelService) GetIntelStatus(ctx context.Context, _ *connect.Request[appv1.GetIntelStatusRequest]) (*connect.Response[appv1.GetIntelStatusResponse], error) {
	sess, err := mustSession(ctx)
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&appv1.GetIntelStatusResponse{Enabled: s.intel.Enabled(sess.UserID)}), nil
}

func (s *intelService) ListIntelItems(ctx context.Context, req *connect.Request[appv1.ListIntelItemsRequest]) (*connect.Response[appv1.ListIntelItemsResponse], error) {
	return intelCall(ctx, s, req, func(userID int64, msg *appv1.ListIntelItemsRequest) (*appv1.ListIntelItemsResponse, error) {
		band, err := intelBandName(msg.GetBand())
		if err != nil {
			return nil, err
		}
		var category string
		switch msg.GetCategory() {
		case appv1.IntelCategory_INTEL_CATEGORY_UNSPECIFIED:
		case appv1.IntelCategory_INTEL_CATEGORY_OWN:
			category = intel.CategoryOwn
		case appv1.IntelCategory_INTEL_CATEGORY_TREND:
			category = intel.CategoryTrend
		default:
			return nil, fmt.Errorf("%w: unknown category", intel.ErrInvalid)
		}
		items, err := s.intel.List(ctx, userID, intel.Filter{Band: band, Category: category, UnreadOnly: msg.GetUnreadOnly()})
		if err != nil {
			return nil, err
		}
		out := &appv1.ListIntelItemsResponse{Items: make([]*appv1.IntelItem, 0, len(items))}
		for _, it := range items {
			out.Items = append(out.Items, intelItemPB(it))
		}
		return out, nil
	})
}

func (s *intelService) MarkIntelItemRead(ctx context.Context, req *connect.Request[appv1.MarkIntelItemReadRequest]) (*connect.Response[appv1.MarkIntelItemReadResponse], error) {
	return intelCall(ctx, s, req, func(userID int64, msg *appv1.MarkIntelItemReadRequest) (*appv1.MarkIntelItemReadResponse, error) {
		if err := s.intel.MarkRead(ctx, userID, msg.GetId()); err != nil {
			return nil, err
		}
		return &appv1.MarkIntelItemReadResponse{}, nil
	})
}

func (s *intelService) MarkAllIntelItemsRead(ctx context.Context, req *connect.Request[appv1.MarkAllIntelItemsReadRequest]) (*connect.Response[appv1.MarkAllIntelItemsReadResponse], error) {
	return intelCall(ctx, s, req, func(userID int64, msg *appv1.MarkAllIntelItemsReadRequest) (*appv1.MarkAllIntelItemsReadResponse, error) {
		band, err := intelBandName(msg.GetBand())
		if err != nil {
			return nil, err
		}
		n, err := s.intel.MarkAllRead(ctx, userID, band)
		if err != nil {
			return nil, err
		}
		return &appv1.MarkAllIntelItemsReadResponse{Marked: int32(n)}, nil
	})
}

func (s *intelService) DeleteIntelItem(ctx context.Context, req *connect.Request[appv1.DeleteIntelItemRequest]) (*connect.Response[appv1.DeleteIntelItemResponse], error) {
	return intelCall(ctx, s, req, func(userID int64, msg *appv1.DeleteIntelItemRequest) (*appv1.DeleteIntelItemResponse, error) {
		if err := s.intel.Delete(ctx, userID, msg.GetId()); err != nil {
			return nil, err
		}
		return &appv1.DeleteIntelItemResponse{}, nil
	})
}

func (s *intelService) CountUnreadHotIntel(ctx context.Context, req *connect.Request[appv1.CountUnreadHotIntelRequest]) (*connect.Response[appv1.CountUnreadHotIntelResponse], error) {
	return intelCall(ctx, s, req, func(userID int64, _ *appv1.CountUnreadHotIntelRequest) (*appv1.CountUnreadHotIntelResponse, error) {
		n, err := s.intel.UnreadHotCount(ctx, userID)
		if err != nil {
			return nil, err
		}
		return &appv1.CountUnreadHotIntelResponse{Count: int32(n)}, nil
	})
}
