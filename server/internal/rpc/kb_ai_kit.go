package rpc

import (
	"context"
	"fmt"
	"strings"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/kb"
	"connectrpc.com/connect"
)

// «Bộ AI» of KbService (ADR 0050): the user's Claude Code plugins, their
// versions and proposals, and the user's decision on a proposal a machine
// checked and left waiting. Package kb keeps each user to their own plugins.

func kbAIKitPluginPB(p kb.AIKitPlugin) *appv1.KbAIKitPlugin {
	return &appv1.KbAIKitPlugin{
		Name: p.Name, Scope: p.Scope, Repo: p.Repo, Description: p.Description, LatestVersion: p.LatestVersion,
		LatestStatus: p.LatestStatus, Pending: int32(p.Pending), Deleted: p.Deleted, CreatedAt: p.CreatedAt.Unix(), UpdatedAt: p.UpdatedAt.Unix(),
	}
}

func kbAIKitVersionPB(v kb.AIKitVersion) *appv1.KbAIKitVersion {
	unix := func(t *time.Time) int64 {
		if t == nil {
			return 0
		}
		return t.Unix()
	}
	return &appv1.KbAIKitVersion{
		Id: v.ID, Name: v.Name, Version: v.Version, Status: v.Status, Files: int32(v.Files), BaseVersion: v.BaseVersion, Bump: v.Bump,
		Summary: v.Summary, ProposedBy: v.ProposedBy, CheckReportJson: string(v.CheckReport), ReviewedBy: v.ReviewedBy, Decision: v.Decision,
		JevJson: string(v.Jev), Reason: v.Reason, RollbackOf: v.RollbackOf, ProposedAt: v.ProposedAt.Unix(), DecidedAt: unix(v.DecidedAt),
		PublishedAt: unix(v.PublishedAt),
	}
}

func (s *kbService) ListKbAIKit(ctx context.Context, req *connect.Request[appv1.ListKbAIKitRequest]) (*connect.Response[appv1.ListKbAIKitResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, _ *appv1.ListKbAIKitRequest) (*appv1.ListKbAIKitResponse, error) {
		list, err := s.kb.ListAIKit(ctx, v)
		if err != nil {
			return nil, err
		}
		out := &appv1.ListKbAIKitResponse{Plugins: make([]*appv1.KbAIKitPlugin, 0, len(list))}
		for _, p := range list {
			out.Plugins = append(out.Plugins, kbAIKitPluginPB(p))
		}
		return out, nil
	})
}

func (s *kbService) GetKbAIKitHistory(ctx context.Context, req *connect.Request[appv1.GetKbAIKitHistoryRequest]) (*connect.Response[appv1.GetKbAIKitHistoryResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.GetKbAIKitHistoryRequest) (*appv1.GetKbAIKitHistoryResponse, error) {
		list, err := s.kb.AIKitHistory(ctx, v, m.GetName())
		if err != nil {
			return nil, err
		}
		out := &appv1.GetKbAIKitHistoryResponse{Versions: make([]*appv1.KbAIKitVersion, 0, len(list))}
		for _, ver := range list {
			out.Versions = append(out.Versions, kbAIKitVersionPB(ver))
		}
		return out, nil
	})
}

func (s *kbService) DecideKbAIKit(ctx context.Context, req *connect.Request[appv1.DecideKbAIKitRequest]) (*connect.Response[appv1.DecideKbAIKitResponse], error) {
	return kbCall(ctx, s, req, func(v kb.Viewer, m *appv1.DecideKbAIKitRequest) (*appv1.DecideKbAIKitResponse, error) {
		// The owner's rejection always says why: the AI session that
		// proposed it reads the reason before proposing again.
		if !m.GetApprove() && strings.TrimSpace(m.GetReason()) == "" {
			return nil, fmt.Errorf("%w: a rejection needs a reason", kb.ErrInvalid)
		}
		ver, err := s.kb.DecideAIKit(ctx, v, m.GetId(), m.GetApprove(), m.GetReason(), m.GetOpId())
		if err != nil {
			return nil, err
		}
		return &appv1.DecideKbAIKitResponse{Version: kbAIKitVersionPB(ver)}, nil
	})
}
