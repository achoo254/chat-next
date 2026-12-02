package rpc

import (
	"context"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/kb"
	"connectrpc.com/connect"
)

// kbShareExpiry is the expiry a request names: unspecified is the default
// (7 days); a value this server does not know is one kb refuses.
func kbShareExpiry(e appv1.KbShareExpiry) kb.ShareExpiry {
	switch e {
	case appv1.KbShareExpiry_KB_SHARE_EXPIRY_UNSPECIFIED, appv1.KbShareExpiry_KB_SHARE_EXPIRY_7_DAYS:
		return kb.Share7Days
	case appv1.KbShareExpiry_KB_SHARE_EXPIRY_NONE:
		return kb.ShareNever
	case appv1.KbShareExpiry_KB_SHARE_EXPIRY_30_DAYS:
		return kb.Share30Day
	}
	return "unknown"
}

func kbShareMessage(st kb.ShareState) *appv1.KbShare {
	out := &appv1.KbShare{IsPublic: st.IsPublic, Indexable: st.Indexable, InMemory: st.InMemory}
	if st.Link != nil {
		out.Link = &appv1.KbShareLink{Last4: st.Link.Last4, CreatedAt: st.Link.CreatedAt.Unix(), ExpiresAt: kbUnix(st.Link.ExpiresAt)}
	}
	return out
}

func (s *kbService) GetKbShare(ctx context.Context, req *connect.Request[appv1.GetKbShareRequest]) (*connect.Response[appv1.GetKbShareResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.GetKbShareRequest) (*appv1.GetKbShareResponse, error) {
		st, err := s.kb.ShareStateOf(ctx, v, m.GetId())
		if err != nil {
			return nil, err
		}
		return &appv1.GetKbShareResponse{Share: kbShareMessage(st)}, nil
	})
}

func (s *kbService) SetKbPublication(ctx context.Context, req *connect.Request[appv1.SetKbPublicationRequest]) (*connect.Response[appv1.SetKbPublicationResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.SetKbPublicationRequest) (*appv1.SetKbPublicationResponse, error) {
		st, err := s.kb.SetPublication(ctx, v, m.GetId(), m.GetPublic(), m.GetIndexable(), m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.SetKbPublicationResponse{Share: kbShareMessage(st)}, nil
	})
}

func (s *kbService) CreateKbShareLink(ctx context.Context, req *connect.Request[appv1.CreateKbShareLinkRequest]) (*connect.Response[appv1.CreateKbShareLinkResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.CreateKbShareLinkRequest) (*appv1.CreateKbShareLinkResponse, error) {
		token, st, err := s.kb.CreateShareLink(ctx, v, m.GetId(), kbShareExpiry(m.GetExpiry()))
		if err != nil {
			return nil, err
		}
		return &appv1.CreateKbShareLinkResponse{Token: token, Share: kbShareMessage(st)}, nil
	})
}

func (s *kbService) RevokeKbShareLink(ctx context.Context, req *connect.Request[appv1.RevokeKbShareLinkRequest]) (*connect.Response[appv1.RevokeKbShareLinkResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.RevokeKbShareLinkRequest) (*appv1.RevokeKbShareLinkResponse, error) {
		st, err := s.kb.RevokeShareLink(ctx, v, m.GetId(), m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.RevokeKbShareLinkResponse{Share: kbShareMessage(st)}, nil
	})
}
