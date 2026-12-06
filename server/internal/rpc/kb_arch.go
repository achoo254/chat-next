package rpc

import (
	"context"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/kb"
	"connectrpc.com/connect"
)

// The Architecture menu of KbService (ADR 0042): the sources with the
// Advisor's and the user's decisions, the reader and keywords, and the news,
// kept by package kb per owner.

var kbArchKinds = map[string]appv1.KbArchSourceKind{
	kb.ArchKindTelegram:     appv1.KbArchSourceKind_KB_ARCH_SOURCE_KIND_TELEGRAM,
	kb.ArchKindRSS:          appv1.KbArchSourceKind_KB_ARCH_SOURCE_KIND_RSS,
	kb.ArchKindHNQuery:      appv1.KbArchSourceKind_KB_ARCH_SOURCE_KIND_HN_QUERY,
	kb.ArchKindGitHubRepo:   appv1.KbArchSourceKind_KB_ARCH_SOURCE_KIND_GITHUB_REPO,
	kb.ArchKindBlueskyActor: appv1.KbArchSourceKind_KB_ARCH_SOURCE_KIND_BLUESKY_ACTOR,
	kb.ArchKindRedditSub:    appv1.KbArchSourceKind_KB_ARCH_SOURCE_KIND_REDDIT_SUB,
}

var kbArchStates = map[string]appv1.KbArchSourceState{
	kb.ArchCandidate: appv1.KbArchSourceState_KB_ARCH_SOURCE_STATE_CANDIDATE,
	kb.ArchTrial:     appv1.KbArchSourceState_KB_ARCH_SOURCE_STATE_TRIAL,
	kb.ArchActive:    appv1.KbArchSourceState_KB_ARCH_SOURCE_STATE_ACTIVE,
	kb.ArchRejected:  appv1.KbArchSourceState_KB_ARCH_SOURCE_STATE_REJECTED,
	kb.ArchDropped:   appv1.KbArchSourceState_KB_ARCH_SOURCE_STATE_DROPPED,
}

var kbArchReadStates = map[string]appv1.KbArchReadState{
	kb.ArchReadOK:          appv1.KbArchReadState_KB_ARCH_READ_STATE_OK,
	kb.ArchReadHidden:      appv1.KbArchReadState_KB_ARCH_READ_STATE_HIDDEN,
	kb.ArchReadNoAI:        appv1.KbArchReadState_KB_ARCH_READ_STATE_NO_AI,
	kb.ArchReadError:       appv1.KbArchReadState_KB_ARCH_READ_STATE_ERROR,
	kb.ArchReadWaitingJoin: appv1.KbArchReadState_KB_ARCH_READ_STATE_WAITING_JOIN,
}

var kbArchDeciders = map[string]appv1.KbArchDecider{
	kb.ArchByAdvisor: appv1.KbArchDecider_KB_ARCH_DECIDER_ADVISOR,
	kb.ArchByOwner:   appv1.KbArchDecider_KB_ARCH_DECIDER_OWNER,
}

var kbArchDecisions = map[appv1.KbArchDecision]string{
	appv1.KbArchDecision_KB_ARCH_DECISION_APPROVE: kb.ArchApprove,
	appv1.KbArchDecision_KB_ARCH_DECISION_REJECT:  kb.ArchReject,
	appv1.KbArchDecision_KB_ARCH_DECISION_DROP:    kb.ArchDrop,
}

var kbArchItemKinds = map[string]appv1.KbArchItemKind{
	kb.ArchItemPattern:    appv1.KbArchItemKind_KB_ARCH_ITEM_KIND_PATTERN,
	kb.ArchItemRelease:    appv1.KbArchItemKind_KB_ARCH_ITEM_KIND_RELEASE,
	kb.ArchItemCaseStudy:  appv1.KbArchItemKind_KB_ARCH_ITEM_KIND_CASE_STUDY,
	kb.ArchItemDiscussion: appv1.KbArchItemKind_KB_ARCH_ITEM_KIND_DISCUSSION,
}

// keyOf is the key of m whose value is v; "" (which kb refuses) for none.
func keyOf[V comparable](m map[string]V, v V) string {
	for k, x := range m {
		if x == v {
			return k
		}
	}
	return ""
}

func archUnix(t *time.Time) int64 {
	if t == nil {
		return 0
	}
	return t.Unix()
}

func kbArchReaderPB(r *kb.IntelReaderMachine) *appv1.KbIntelReader {
	if r == nil {
		return nil
	}
	return &appv1.KbIntelReader{MachineId: r.MachineID, Name: r.Name, Gone: r.Gone, ChosenAt: r.ChosenAt.Unix(), SeenAt: archUnix(r.SeenAt)}
}

func kbArchSourceListPB(l kb.ArchSourceList) *appv1.KbArchSourceList {
	out := &appv1.KbArchSourceList{
		Reader: kbArchReaderPB(l.Reader), IntelReader: kbArchReaderPB(l.IntelReader), Keywords: l.Keywords,
		Sources: make([]*appv1.KbArchSource, 0, len(l.Sources)), MaxKeywords: kb.ArchKeywordsMax,
	}
	for _, s := range l.Sources {
		src := &appv1.KbArchSource{
			Id: s.ID, Kind: kbArchKinds[s.Kind], Ref: s.Ref, Title: s.Title, State: kbArchStates[s.State],
			JoinedByFeature: s.JoinedByFeature, Seen: int32(s.Seen), Kept: int32(s.Kept), TrialSince: archUnix(s.TrialSince),
			SampleReason: s.SampleReason, DecidedBy: kbArchDeciders[s.DecidedBy], DecisionReason: s.DecisionReason,
			DecidedAt: archUnix(s.DecidedAt), AskCount: int32(s.AskCount), NextAskAt: archUnix(s.NextAskAt),
			ReadState: kbArchReadStates[s.ReadState], Error: s.Error, JoinRequestedAt: archUnix(s.JoinRequestedAt),
			HiddenFromAi: s.HiddenFromAI, ReadAt: archUnix(s.ReadAt), CreatedAt: s.CreatedAt.Unix(), AddedByOwner: s.Origin == kb.ArchOriginOwner,
		}
		if s.ChatID != nil {
			src.ChatId = *s.ChatID
		}
		if s.Score != nil {
			src.HasScore, src.Score = true, int32(*s.Score)
		}
		if s.DecisionP != nil {
			src.HasDecisionP, src.DecisionP = true, int32(*s.DecisionP)
		}
		out.Sources = append(out.Sources, src)
	}
	return out
}

func (s *kbService) GetArchSources(ctx context.Context, req *connect.Request[appv1.GetArchSourcesRequest]) (*connect.Response[appv1.GetArchSourcesResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, _ *appv1.GetArchSourcesRequest) (*appv1.GetArchSourcesResponse, error) {
		l, err := s.kb.ArchSources(ctx, v)
		if err != nil {
			return nil, err
		}
		return &appv1.GetArchSourcesResponse{List: kbArchSourceListPB(l)}, nil
	})
}

func (s *kbService) AddArchSource(ctx context.Context, req *connect.Request[appv1.AddArchSourceRequest]) (*connect.Response[appv1.AddArchSourceResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.AddArchSourceRequest) (*appv1.AddArchSourceResponse, error) {
		in := kb.ArchSourceInput{Kind: keyOf(kbArchKinds, m.GetKind()), Ref: m.GetRef(), Title: m.GetTitle()}
		l, err := s.kb.AddArchSource(ctx, v, in, m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.AddArchSourceResponse{List: kbArchSourceListPB(l)}, nil
	})
}

func (s *kbService) OverrideArchSource(ctx context.Context, req *connect.Request[appv1.OverrideArchSourceRequest]) (*connect.Response[appv1.OverrideArchSourceResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.OverrideArchSourceRequest) (*appv1.OverrideArchSourceResponse, error) {
		l, err := s.kb.OverrideArchSource(ctx, v, m.GetId(), kbArchDecisions[m.GetDecision()], m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.OverrideArchSourceResponse{List: kbArchSourceListPB(l)}, nil
	})
}

func (s *kbService) SetArchReader(ctx context.Context, req *connect.Request[appv1.SetArchReaderRequest]) (*connect.Response[appv1.SetArchReaderResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.SetArchReaderRequest) (*appv1.SetArchReaderResponse, error) {
		l, err := s.kb.SetArchReader(ctx, v, m.GetMachineId(), m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.SetArchReaderResponse{List: kbArchSourceListPB(l)}, nil
	})
}

func (s *kbService) SetArchKeywords(ctx context.Context, req *connect.Request[appv1.SetArchKeywordsRequest]) (*connect.Response[appv1.SetArchKeywordsResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.SetArchKeywordsRequest) (*appv1.SetArchKeywordsResponse, error) {
		l, err := s.kb.SetArchKeywords(ctx, v, m.GetKeywords(), m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.SetArchKeywordsResponse{List: kbArchSourceListPB(l)}, nil
	})
}

func (s *kbService) ListArchItems(ctx context.Context, req *connect.Request[appv1.ListArchItemsRequest]) (*connect.Response[appv1.ListArchItemsResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.ListArchItemsRequest) (*appv1.ListArchItemsResponse, error) {
		f := kb.ArchItemFilter{UnreadOnly: m.GetUnreadOnly(), BeforeID: m.GetBeforeId(), Limit: int(m.GetLimit())}
		if m.GetKind() != appv1.KbArchItemKind_KB_ARCH_ITEM_KIND_UNSPECIFIED {
			if f.Kind = keyOf(kbArchItemKinds, m.GetKind()); f.Kind == "" {
				f.Kind = "unknown"
			}
		}
		items, err := s.kb.ListArchItems(ctx, v, f)
		if err != nil {
			return nil, err
		}
		out := &appv1.ListArchItemsResponse{Items: make([]*appv1.KbArchItem, 0, len(items))}
		for _, it := range items {
			out.Items = append(out.Items, &appv1.KbArchItem{
				Id: it.ID, Kind: kbArchItemKinds[it.Kind], Title: it.Title, Summary: it.Summary, Unreadable: it.Unreadable,
				PrimaryUrl: it.PrimaryURL, PrimaryHost: it.PrimaryHost, SourceIds: it.SourceIDs, SourceCount: int32(it.SourceCount),
				SocialScore: int32(it.SocialScore), Score: int32(it.Score), FirstSeenAt: it.FirstSeenAt.Unix(), LastSeenAt: it.LastSeenAt.Unix(),
				ReadAt: archUnix(it.ReadAt), OriginalTitle: it.OriginalTitle,
			})
		}
		return out, nil
	})
}

func (s *kbService) MarkArchItemsRead(ctx context.Context, req *connect.Request[appv1.MarkArchItemsReadRequest]) (*connect.Response[appv1.MarkArchItemsReadResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.MarkArchItemsReadRequest) (*appv1.MarkArchItemsReadResponse, error) {
		n, err := s.kb.MarkArchItemsRead(ctx, v, m.GetIds(), m.GetAll(), m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.MarkArchItemsReadResponse{Marked: int32(n)}, nil
	})
}

func (s *kbService) CountArchUnread(ctx context.Context, req *connect.Request[appv1.CountArchUnreadRequest]) (*connect.Response[appv1.CountArchUnreadResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, _ *appv1.CountArchUnreadRequest) (*appv1.CountArchUnreadResponse, error) {
		n, err := s.kb.CountArchUnread(ctx, v)
		if err != nil {
			return nil, err
		}
		return &appv1.CountArchUnreadResponse{Count: int32(n)}, nil
	})
}

func (s *kbService) GetArchNotes(ctx context.Context, req *connect.Request[appv1.GetArchNotesRequest]) (*connect.Response[appv1.GetArchNotesResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, _ *appv1.GetArchNotesRequest) (*appv1.GetArchNotesResponse, error) {
		view, err := s.kb.ArchNotes(ctx, v)
		if err != nil {
			return nil, err
		}
		out := &appv1.GetArchNotesResponse{Notes: make([]*appv1.KbArchNote, 0, len(view.Notes))}
		if d := view.Digest; d != nil {
			out.Digest = &appv1.KbArchDigest{DocumentId: d.DocumentID, Title: d.Title, Week: d.Week, UpdatedAt: d.UpdatedAt.Unix(), Excerpt: d.Excerpt}
		}
		for _, n := range view.Notes {
			out.Notes = append(out.Notes, &appv1.KbArchNote{DocumentId: n.DocumentID, Title: n.Title, UpdatedAt: n.UpdatedAt.Unix()})
		}
		return out, nil
	})
}
