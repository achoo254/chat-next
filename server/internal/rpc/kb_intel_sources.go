package rpc

import (
	"context"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/kb"
	"connectrpc.com/connect"
)

// The intelligence sources of KbService (ADR 0041): one list per account
// and the machine chosen to read it, kept by package kb per owner.

var kbIntelSourceStates = map[string]appv1.KbIntelSourceState{
	kb.IntelSourceOK:     appv1.KbIntelSourceState_KB_INTEL_SOURCE_STATE_OK,
	kb.IntelSourceHidden: appv1.KbIntelSourceState_KB_INTEL_SOURCE_STATE_HIDDEN,
	kb.IntelSourceNoAI:   appv1.KbIntelSourceState_KB_INTEL_SOURCE_STATE_NO_AI,
	kb.IntelSourceError:  appv1.KbIntelSourceState_KB_INTEL_SOURCE_STATE_ERROR,
}

func kbIntelSourceListPB(l kb.IntelSourceList) *appv1.KbIntelSourceList {
	out := &appv1.KbIntelSourceList{Sources: make([]*appv1.KbIntelSource, 0, len(l.Sources)), MaxSources: kb.IntelSourcesMax}
	for _, s := range l.Sources {
		src := &appv1.KbIntelSource{
			ChatId: s.ChatID, Title: s.Title, App: s.App, State: kbIntelSourceStates[s.State], Error: s.Error,
			HiddenFromAi: s.HiddenFromAI, CreatedAt: s.CreatedAt.Unix(),
		}
		if s.SeenSeq != nil {
			src.Started, src.SeenSeq = true, *s.SeenSeq
		}
		if s.ReadAt != nil {
			src.ReadAt = s.ReadAt.Unix()
		}
		out.Sources = append(out.Sources, src)
	}
	if r := l.Reader; r != nil {
		out.Reader = &appv1.KbIntelReader{MachineId: r.MachineID, Name: r.Name, Gone: r.Gone, ChosenAt: r.ChosenAt.Unix()}
		if r.SeenAt != nil {
			out.Reader.SeenAt = r.SeenAt.Unix()
		}
	}
	return out
}

func (s *kbService) ListKbIntelSources(ctx context.Context, req *connect.Request[appv1.ListKbIntelSourcesRequest]) (*connect.Response[appv1.ListKbIntelSourcesResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, _ *appv1.ListKbIntelSourcesRequest) (*appv1.ListKbIntelSourcesResponse, error) {
		l, err := s.kb.IntelSources(ctx, v)
		if err != nil {
			return nil, err
		}
		return &appv1.ListKbIntelSourcesResponse{List: kbIntelSourceListPB(l)}, nil
	})
}

func (s *kbService) SetKbIntelSource(ctx context.Context, req *connect.Request[appv1.SetKbIntelSourceRequest]) (*connect.Response[appv1.SetKbIntelSourceResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.SetKbIntelSourceRequest) (*appv1.SetKbIntelSourceResponse, error) {
		in := kb.IntelSourceInput{ChatID: m.GetChatId(), Title: m.GetTitle(), App: m.GetApp()}
		l, err := s.kb.SetIntelSource(ctx, v, in, m.GetOn(), m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.SetKbIntelSourceResponse{List: kbIntelSourceListPB(l)}, nil
	})
}

func (s *kbService) SetKbIntelReader(ctx context.Context, req *connect.Request[appv1.SetKbIntelReaderRequest]) (*connect.Response[appv1.SetKbIntelReaderResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.SetKbIntelReaderRequest) (*appv1.SetKbIntelReaderResponse, error) {
		l, err := s.kb.SetIntelReader(ctx, v, m.GetMachineId(), m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.SetKbIntelReaderResponse{List: kbIntelSourceListPB(l)}, nil
	})
}
