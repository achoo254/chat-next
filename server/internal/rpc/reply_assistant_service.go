package rpc

import (
	"context"
	"log/slog"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/gen/app/v1/appv1connect"
	"app.local/server/internal/replyassist"
	"connectrpc.com/connect"
)

// replyAssistantService implements ReplyAssistantService: the caller's
// reply analyses, contact profiles, open items and caps. The rules live in
// package replyassist; every call is scoped to the caller.
type replyAssistantService struct {
	appv1connect.UnimplementedReplyAssistantServiceHandler
	replies *replyassist.Service
	logger  *slog.Logger
}

// replyCall is call with the reply assistant's errors mapped to the wire.
func replyCall[Req, Resp any](ctx context.Context, s *replyAssistantService, req *connect.Request[Req],
	fn func(me int64, msg *Req) (*Resp, error),
) (*connect.Response[Resp], error) {
	return call(ctx, s.logger, req, func(me int64, m *Req) (*Resp, error) {
		resp, err := fn(me, m)
		if mapped, ok := replyassist.ConnectError(err); ok {
			return nil, mapped
		}
		return resp, err
	})
}

func (s *replyAssistantService) GetChatAnalysis(ctx context.Context, req *connect.Request[appv1.GetChatAnalysisRequest]) (*connect.Response[appv1.GetChatAnalysisResponse], error) {
	return replyCall(ctx, s, req, func(me int64, m *appv1.GetChatAnalysisRequest) (*appv1.GetChatAnalysisResponse, error) {
		return s.replies.GetChatAnalysis(ctx, me, m.GetChatId())
	})
}

func (s *replyAssistantService) ListContactProfiles(ctx context.Context, req *connect.Request[appv1.ListContactProfilesRequest]) (*connect.Response[appv1.ListContactProfilesResponse], error) {
	return replyCall(ctx, s, req, func(me int64, m *appv1.ListContactProfilesRequest) (*appv1.ListContactProfilesResponse, error) {
		list, err := s.replies.ListContactProfiles(ctx, me, m.GetApp())
		return &appv1.ListContactProfilesResponse{Profiles: list}, err
	})
}

func (s *replyAssistantService) UpsertContactProfile(ctx context.Context, req *connect.Request[appv1.UpsertContactProfileRequest]) (*connect.Response[appv1.UpsertContactProfileResponse], error) {
	return replyCall(ctx, s, req, func(me int64, m *appv1.UpsertContactProfileRequest) (*appv1.UpsertContactProfileResponse, error) {
		p, err := s.replies.UpsertContactProfile(ctx, me, m)
		return &appv1.UpsertContactProfileResponse{Profile: p}, err
	})
}

func (s *replyAssistantService) DeleteContactProfile(ctx context.Context, req *connect.Request[appv1.DeleteContactProfileRequest]) (*connect.Response[appv1.DeleteContactProfileResponse], error) {
	return replyCall(ctx, s, req, func(me int64, m *appv1.DeleteContactProfileRequest) (*appv1.DeleteContactProfileResponse, error) {
		return &appv1.DeleteContactProfileResponse{}, s.replies.DeleteContactProfile(ctx, me, m.GetUserId())
	})
}

func (s *replyAssistantService) ListOpenItems(ctx context.Context, req *connect.Request[appv1.ListOpenItemsRequest]) (*connect.Response[appv1.ListOpenItemsResponse], error) {
	return replyCall(ctx, s, req, func(me int64, m *appv1.ListOpenItemsRequest) (*appv1.ListOpenItemsResponse, error) {
		items, err := s.replies.ListOpenItems(ctx, me, m.GetProfileUserId(), m.GetIncludeClosed())
		return &appv1.ListOpenItemsResponse{Items: items}, err
	})
}

func (s *replyAssistantService) UpdateOpenItem(ctx context.Context, req *connect.Request[appv1.UpdateOpenItemRequest]) (*connect.Response[appv1.UpdateOpenItemResponse], error) {
	return replyCall(ctx, s, req, func(me int64, m *appv1.UpdateOpenItemRequest) (*appv1.UpdateOpenItemResponse, error) {
		item, err := s.replies.UpdateOpenItem(ctx, me, m)
		return &appv1.UpdateOpenItemResponse{Item: item}, err
	})
}

func (s *replyAssistantService) ListContactCandidates(ctx context.Context, req *connect.Request[appv1.ListContactCandidatesRequest]) (*connect.Response[appv1.ListContactCandidatesResponse], error) {
	return replyCall(ctx, s, req, func(me int64, _ *appv1.ListContactCandidatesRequest) (*appv1.ListContactCandidatesResponse, error) {
		list, err := s.replies.ListContactCandidates(ctx, me)
		return &appv1.ListContactCandidatesResponse{Candidates: list}, err
	})
}

func (s *replyAssistantService) RecordDraftOutcome(ctx context.Context, req *connect.Request[appv1.RecordDraftOutcomeRequest]) (*connect.Response[appv1.RecordDraftOutcomeResponse], error) {
	return replyCall(ctx, s, req, func(me int64, m *appv1.RecordDraftOutcomeRequest) (*appv1.RecordDraftOutcomeResponse, error) {
		return &appv1.RecordDraftOutcomeResponse{}, s.replies.RecordDraftOutcome(ctx, me, m)
	})
}

func (s *replyAssistantService) GetReplyStats(ctx context.Context, req *connect.Request[appv1.GetReplyStatsRequest]) (*connect.Response[appv1.GetReplyStatsResponse], error) {
	return replyCall(ctx, s, req, func(me int64, _ *appv1.GetReplyStatsRequest) (*appv1.GetReplyStatsResponse, error) {
		return s.replies.GetReplyStats(ctx, me)
	})
}

func (s *replyAssistantService) GetReplySettings(ctx context.Context, req *connect.Request[appv1.GetReplySettingsRequest]) (*connect.Response[appv1.GetReplySettingsResponse], error) {
	return replyCall(ctx, s, req, func(me int64, _ *appv1.GetReplySettingsRequest) (*appv1.GetReplySettingsResponse, error) {
		return s.replies.GetReplySettings(ctx, me)
	})
}

func (s *replyAssistantService) SetReplySettings(ctx context.Context, req *connect.Request[appv1.SetReplySettingsRequest]) (*connect.Response[appv1.SetReplySettingsResponse], error) {
	return replyCall(ctx, s, req, func(me int64, m *appv1.SetReplySettingsRequest) (*appv1.SetReplySettingsResponse, error) {
		settings, err := s.replies.SetReplySettings(ctx, me, m.GetSettings())
		return &appv1.SetReplySettingsResponse{Settings: settings}, err
	})
}

func (s *replyAssistantService) GetChatAiSettings(ctx context.Context, req *connect.Request[appv1.GetChatAiSettingsRequest]) (*connect.Response[appv1.GetChatAiSettingsResponse], error) {
	return replyCall(ctx, s, req, func(me int64, m *appv1.GetChatAiSettingsRequest) (*appv1.GetChatAiSettingsResponse, error) {
		settings, err := s.replies.GetChatAiSettings(ctx, me, m.GetChatId())
		return &appv1.GetChatAiSettingsResponse{Settings: settings}, err
	})
}

func (s *replyAssistantService) SetChatAiSettings(ctx context.Context, req *connect.Request[appv1.SetChatAiSettingsRequest]) (*connect.Response[appv1.SetChatAiSettingsResponse], error) {
	return replyCall(ctx, s, req, func(me int64, m *appv1.SetChatAiSettingsRequest) (*appv1.SetChatAiSettingsResponse, error) {
		settings, err := s.replies.SetChatAiSettings(ctx, me, m.GetSettings())
		return &appv1.SetChatAiSettingsResponse{Settings: settings}, err
	})
}

func (s *replyAssistantService) ListChatAiSettings(ctx context.Context, req *connect.Request[appv1.ListChatAiSettingsRequest]) (*connect.Response[appv1.ListChatAiSettingsResponse], error) {
	return replyCall(ctx, s, req, func(me int64, _ *appv1.ListChatAiSettingsRequest) (*appv1.ListChatAiSettingsResponse, error) {
		list, err := s.replies.ListChatAiSettings(ctx, me)
		return &appv1.ListChatAiSettingsResponse{Settings: list}, err
	})
}
