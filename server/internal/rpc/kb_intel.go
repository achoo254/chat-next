package rpc

import (
	"context"
	"fmt"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/kb"
	"connectrpc.com/connect"
)

// The security news of KbService (ADR 0040): package kb keeps it per owner,
// so another user's item is kb_not_found like one that does not exist.

var (
	kbIntelBands = map[string]appv1.KbIntelBand{kb.IntelHot: appv1.KbIntelBand_KB_INTEL_BAND_HOT, kb.IntelDigest: appv1.KbIntelBand_KB_INTEL_BAND_DIGEST, kb.IntelLow: appv1.KbIntelBand_KB_INTEL_BAND_LOW}
	kbIntelCats  = map[string]appv1.KbIntelCategory{
		kb.IntelOwn: appv1.KbIntelCategory_KB_INTEL_CATEGORY_OWN, kb.IntelTrend: appv1.KbIntelCategory_KB_INTEL_CATEGORY_TREND,
	}
	kbIntelTrusts = map[string]appv1.KbIntelTrust{
		kb.IntelUnverified: appv1.KbIntelTrust_KB_INTEL_TRUST_UNVERIFIED, kb.IntelSourced: appv1.KbIntelTrust_KB_INTEL_TRUST_SOURCED,
	}
)

// kbIntelBand is the band of a request; UNSPECIFIED is any, an unknown
// value is invalid.
func kbIntelBand(b appv1.KbIntelBand) (string, error) {
	switch b {
	case appv1.KbIntelBand_KB_INTEL_BAND_UNSPECIFIED:
		return "", nil
	case appv1.KbIntelBand_KB_INTEL_BAND_HOT:
		return kb.IntelHot, nil
	case appv1.KbIntelBand_KB_INTEL_BAND_DIGEST:
		return kb.IntelDigest, nil
	case appv1.KbIntelBand_KB_INTEL_BAND_LOW:
		return kb.IntelLow, nil
	}
	return "", fmt.Errorf("%w: unknown band", kb.ErrInvalid)
}

func kbIntelCategory(c appv1.KbIntelCategory) (string, error) {
	switch c {
	case appv1.KbIntelCategory_KB_INTEL_CATEGORY_UNSPECIFIED:
		return "", nil
	case appv1.KbIntelCategory_KB_INTEL_CATEGORY_OWN:
		return kb.IntelOwn, nil
	case appv1.KbIntelCategory_KB_INTEL_CATEGORY_TREND:
		return kb.IntelTrend, nil
	}
	return "", fmt.Errorf("%w: unknown category", kb.ErrInvalid)
}

func kbIntelItemPB(it kb.IntelItem) *appv1.KbIntelItem {
	out := &appv1.KbIntelItem{
		Id: it.ID, Band: kbIntelBands[it.Band], Category: kbIntelCats[it.Category], Trust: kbIntelTrusts[it.Trust], Score: int32(it.Score),
		Text: it.Text, Unreadable: it.Unreadable, Cves: it.CVEs, Entities: it.Entities, LinkHosts: it.LinkHosts,
		ChatCount: int32(it.ChatCount), FirstSeenAt: it.FirstSeenAt.Unix(), LastSeenAt: it.LastSeenAt.Unix(),
	}
	if it.ReadAt != nil {
		out.ReadAt = it.ReadAt.Unix()
	}
	return out
}

func (s *kbService) ListKbIntel(ctx context.Context, req *connect.Request[appv1.ListKbIntelRequest]) (*connect.Response[appv1.ListKbIntelResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.ListKbIntelRequest) (*appv1.ListKbIntelResponse, error) {
		band, err := kbIntelBand(m.GetBand())
		if err != nil {
			return nil, err
		}
		category, err := kbIntelCategory(m.GetCategory())
		if err != nil {
			return nil, err
		}
		items, err := s.kb.ListIntel(ctx, v, kb.IntelFilter{Band: band, Category: category, UnreadOnly: m.GetUnreadOnly()})
		if err != nil {
			return nil, err
		}
		out := &appv1.ListKbIntelResponse{Items: make([]*appv1.KbIntelItem, 0, len(items))}
		for _, it := range items {
			out.Items = append(out.Items, kbIntelItemPB(it))
		}
		return out, nil
	})
}

func (s *kbService) MarkKbIntelRead(ctx context.Context, req *connect.Request[appv1.MarkKbIntelReadRequest]) (*connect.Response[appv1.MarkKbIntelReadResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.MarkKbIntelReadRequest) (*appv1.MarkKbIntelReadResponse, error) {
		if err := s.kb.MarkIntelRead(ctx, v, m.GetId(), m.GetOpId()); err != nil {
			return nil, err
		}
		return &appv1.MarkKbIntelReadResponse{}, nil
	})
}

func (s *kbService) MarkAllKbIntelRead(ctx context.Context, req *connect.Request[appv1.MarkAllKbIntelReadRequest]) (*connect.Response[appv1.MarkAllKbIntelReadResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.MarkAllKbIntelReadRequest) (*appv1.MarkAllKbIntelReadResponse, error) {
		band, err := kbIntelBand(m.GetBand())
		if err != nil {
			return nil, err
		}
		n, err := s.kb.MarkAllIntelRead(ctx, v, band, m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.MarkAllKbIntelReadResponse{Marked: int32(n)}, nil
	})
}

func (s *kbService) DeleteKbIntel(ctx context.Context, req *connect.Request[appv1.DeleteKbIntelRequest]) (*connect.Response[appv1.DeleteKbIntelResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.DeleteKbIntelRequest) (*appv1.DeleteKbIntelResponse, error) {
		if err := s.kb.DeleteIntel(ctx, v, m.GetId(), m.GetOpId()); err != nil {
			return nil, err
		}
		return &appv1.DeleteKbIntelResponse{}, nil
	})
}

func (s *kbService) CountKbIntelHot(ctx context.Context, req *connect.Request[appv1.CountKbIntelHotRequest]) (*connect.Response[appv1.CountKbIntelHotResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, _ *appv1.CountKbIntelHotRequest) (*appv1.CountKbIntelHotResponse, error) {
		n, err := s.kb.CountIntelHot(ctx, v)
		if err != nil {
			return nil, err
		}
		return &appv1.CountKbIntelHotResponse{Count: int32(n)}, nil
	})
}
