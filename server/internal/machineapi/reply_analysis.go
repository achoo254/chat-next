package machineapi

import (
	"context"
	"errors"
	"strconv"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/ratelimit"
	"app.local/server/internal/replyassist"
	"app.local/server/internal/store"
	"connectrpc.com/connect"
)

// The reply assistant (owner, 29/11/2026): a machine of the user that keeps
// the work credentials analyses a Telegram chat the user opened, with its
// own sign-in to the chat and one read-only AI turn, and stores the result
// here. The rules (the chat, the caps, through_seq only moving forward,
// profiles only for people the user keeps) live in package replyassist;
// this file authenticates the machine and applies its budget.

// ReplyAnalyzer serves the machine side of the reply assistant
// (replyassist.Service).
type ReplyAnalyzer interface {
	BeginChatAnalysis(ctx context.Context, owner int64, b replyassist.Begin) (*appv1.BeginChatAnalysisResponse, error)
	PutChatAnalysis(ctx context.Context, owner int64, r replyassist.PutResult) (*appv1.PutChatAnalysisResponse, error)
	PutContactSuggestions(ctx context.Context, owner int64, workCredentials bool, list []*appv1.ContactSuggestion) (int32, error)
}

var (
	// limitReplyRuns bounds the runs one machine begins (one per opened
	// chat; the daily cap bounds the day).
	limitReplyRuns = ratelimit.Rule{Rate: 0.2, Burst: 10}
	// limitReplyPuts bounds the results and suggestions one machine stores.
	limitReplyPuts = ratelimit.Rule{Rate: 0.2, Burst: 10}
)

// replyMachine authenticates a live machine for the reply assistant and
// applies the budget rule of the call.
func (s *Service) replyMachine(ctx context.Context, req connect.AnyRequest, rule ratelimit.Rule, key string) (store.AuthenticatedMachine, error) {
	if s.cfg.Replies == nil {
		return store.AuthenticatedMachine{}, connect.NewError(connect.CodeUnimplemented, errors.New("the reply assistant is not served"))
	}
	machine, err := s.liveMachine(ctx, req)
	if err != nil {
		return machine, err
	}
	if !s.limiter.Allow(rule, key+":"+strconv.FormatInt(machine.ID, 10)) {
		return machine, connect.NewError(connect.CodeResourceExhausted, errors.New("rate_limited: too many calls; retry later"))
	}
	return machine, nil
}

// replyError maps an error of the reply assistant.
func (s *Service) replyError(ctx context.Context, procedure string, err error) error {
	if mapped, ok := replyassist.ConnectError(err); ok {
		return mapped
	}
	return s.internal(ctx, procedure, err)
}

func (s *Service) BeginChatAnalysis(ctx context.Context, req *connect.Request[appv1.BeginChatAnalysisRequest]) (*connect.Response[appv1.BeginChatAnalysisResponse], error) {
	machine, err := s.replyMachine(ctx, req, limitReplyRuns, "replyrun")
	if err != nil {
		return nil, err
	}
	out, err := s.cfg.Replies.BeginChatAnalysis(ctx, machine.UserID, replyassist.Begin{
		MachineID: machine.ID, WorkCredentials: machine.WorkCredentials, ChatID: req.Msg.GetChatId(), Deep: req.Msg.GetDeep(),
	})
	if err != nil {
		return nil, s.replyError(ctx, req.Spec().Procedure, err)
	}
	return connect.NewResponse(out), nil
}

func (s *Service) PutChatAnalysis(ctx context.Context, req *connect.Request[appv1.PutChatAnalysisRequest]) (*connect.Response[appv1.PutChatAnalysisResponse], error) {
	machine, err := s.replyMachine(ctx, req, limitReplyPuts, "replyput")
	if err != nil {
		return nil, err
	}
	out, err := s.cfg.Replies.PutChatAnalysis(ctx, machine.UserID, replyassist.PutResult{MachineID: machine.ID, Request: req.Msg})
	if err != nil {
		return nil, s.replyError(ctx, req.Spec().Procedure, err)
	}
	return connect.NewResponse(out), nil
}

func (s *Service) PutContactSuggestions(ctx context.Context, req *connect.Request[appv1.PutContactSuggestionsRequest]) (*connect.Response[appv1.PutContactSuggestionsResponse], error) {
	machine, err := s.replyMachine(ctx, req, limitReplyPuts, "replyput")
	if err != nil {
		return nil, err
	}
	stored, err := s.cfg.Replies.PutContactSuggestions(ctx, machine.UserID, machine.WorkCredentials, req.Msg.GetSuggestions())
	if err != nil {
		return nil, s.replyError(ctx, req.Spec().Procedure, err)
	}
	return connect.NewResponse(&appv1.PutContactSuggestionsResponse{Stored: stored}), nil
}
