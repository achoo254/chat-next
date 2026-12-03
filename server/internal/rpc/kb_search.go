package rpc

import (
	"context"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/kb"
	"connectrpc.com/connect"
)

// kbSearchScope is the scope a search request names: unspecified is the
// default (personal); a value this server does not know is one kb refuses.
func kbSearchScope(sc appv1.KbSearchScope) kb.SearchScope {
	switch sc {
	case appv1.KbSearchScope_KB_SEARCH_SCOPE_UNSPECIFIED:
		return ""
	case appv1.KbSearchScope_KB_SEARCH_SCOPE_PERSONAL:
		return kb.SearchPersonal
	case appv1.KbSearchScope_KB_SEARCH_SCOPE_LIBRARY:
		return kb.SearchLibrary
	case appv1.KbSearchScope_KB_SEARCH_SCOPE_ALL:
		return kb.SearchAll
	}
	return "unknown"
}

func (s *kbService) SearchKb(ctx context.Context, req *connect.Request[appv1.SearchKbRequest]) (*connect.Response[appv1.SearchKbResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.SearchKbRequest) (*appv1.SearchKbResponse, error) {
		page, err := s.kb.Search(ctx, v, kb.SearchRequest{
			Query: m.GetQuery(), Scope: kbSearchScope(m.GetScope()), Limit: int(m.GetLimit()), Offset: int(m.GetOffset()),
		})
		if err != nil {
			return nil, err
		}
		return &appv1.SearchKbResponse{NextOffset: int32(page.NextOffset), Suggestion: page.Suggestion,
			Hits: kbSearchHits(page.Hits), Near: kbSearchHits(page.Near)}, nil
	})
}

func kbSearchHits(hits []kb.SearchHit) []*appv1.KbSearchHit {
	out := make([]*appv1.KbSearchHit, len(hits))
	for i, h := range hits {
		parts := make([]*appv1.KbSnippetPart, len(h.Snippet))
		for j, p := range h.Snippet {
			parts[j] = &appv1.KbSnippetPart{Text: p.Text, Match: p.Match}
		}
		out[i] = &appv1.KbSearchHit{Document: kbDocumentMessage(h.Document), Anchor: h.Anchor, Heading: h.Heading,
			Snippet: parts, Exact: h.Exact}
	}
	return out
}

func (s *kbService) SetKbDocumentHiddenFromAI(ctx context.Context, req *connect.Request[appv1.SetKbDocumentHiddenFromAIRequest]) (*connect.Response[appv1.SetKbDocumentHiddenFromAIResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.SetKbDocumentHiddenFromAIRequest) (*appv1.SetKbDocumentHiddenFromAIResponse, error) {
		d, err := s.kb.SetDocumentHiddenFromAI(ctx, v, m.GetId(), m.GetHidden(), m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.SetKbDocumentHiddenFromAIResponse{Document: kbDocumentMessage(d)}, nil
	})
}

func (s *kbService) SetKbCollectionHiddenFromAI(ctx context.Context, req *connect.Request[appv1.SetKbCollectionHiddenFromAIRequest]) (*connect.Response[appv1.SetKbCollectionHiddenFromAIResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.SetKbCollectionHiddenFromAIRequest) (*appv1.SetKbCollectionHiddenFromAIResponse, error) {
		c, err := s.kb.SetCollectionHiddenFromAI(ctx, v, m.GetId(), m.GetHidden(), m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.SetKbCollectionHiddenFromAIResponse{Collection: kbCollectionMessage(c)}, nil
	})
}
