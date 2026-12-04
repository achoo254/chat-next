package machineapi

import (
	"context"
	"errors"
	"strconv"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/auth"
	"app.local/server/internal/kbmeaning"
	"app.local/server/internal/ratelimit"
	"app.local/server/internal/store"
	"connectrpc.com/connect"
)

// Search by meaning of the knowledge base (ADR 0035, package kbmeaning):
// a machine holds WaitForKbWork until a search of its owner waits, then
// takes it with ClaimKbSearch, reads passages with GetKbSearchPassages
// and ends it with PutKbSearchResult. The poll carries only the machine
// secret and learns only that there is work; the three reads also need an
// access token of the same owner, held by tunelo-agent with kb:read, in
// X-Account-Token.

// KBSearches serves the machine side of a search by meaning
// (kbmeaning.Coordinator).
type KBSearches interface {
	Wait(ctx context.Context, owner, machine int64) bool
	Claim(ctx context.Context, owner, machine int64, workID string) (kbmeaning.Claim, error)
	Refuse(owner int64)
	Passages(ctx context.Context, owner, machine int64, workID string, refs []string) ([]kbmeaning.Passage, error)
	Put(machine int64, workID string, hits []kbmeaning.Hit, failed bool) error
}

const (
	// accountTokenHeader carries the owner's access token beside the
	// machine secret.
	accountTokenHeader = "X-Account-Token"
	// agentClientID is the only client the IdP gives kb:read.
	agentClientID = "tunelo-agent"
	kbReadScope   = "kb:read"
	maxWorkIDLen  = 64
	maxRefLen     = 8
	maxHitsPut    = 64
)

var (
	// limitKBPolls bounds the polls of one machine (one per 25 s, again
	// right after each search).
	limitKBPolls = ratelimit.Rule{Rate: 1, Burst: 20}
	// limitKBReads bounds the claims, passages and results of one machine.
	limitKBReads = ratelimit.Rule{Rate: 5, Burst: 40}
)

func (s *Service) WaitForKbWork(ctx context.Context, req *connect.Request[appv1.WaitForKbWorkRequest]) (*connect.Response[appv1.WaitForKbWorkResponse], error) {
	machine, err := s.kbMachine(ctx, req, limitKBPolls, "kbpoll")
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&appv1.WaitForKbWorkResponse{KbSearch: s.cfg.KBSearches.Wait(ctx, machine.UserID, machine.ID)}), nil
}

func (s *Service) ClaimKbSearch(ctx context.Context, req *connect.Request[appv1.ClaimKbSearchRequest]) (*connect.Response[appv1.ClaimKbSearchResponse], error) {
	if len(req.Msg.GetWorkId()) > maxWorkIDLen {
		return nil, invalid("invalid work_id")
	}
	machine, err := s.kbReader(ctx, req)
	if err != nil {
		return nil, err
	}
	claim, err := s.cfg.KBSearches.Claim(ctx, machine.UserID, machine.ID, req.Msg.GetWorkId())
	if err != nil {
		return nil, s.kbSearchError(ctx, req.Spec().Procedure, err)
	}
	out := &appv1.ClaimKbSearchResponse{WorkId: claim.WorkID, Query: claim.Query,
		MsLeft: int32(claim.MsLeft), ValidForMs: int32(claim.ValidForMs)} //nolint:gosec // bounded by kbmeaning.Budget
	for _, d := range claim.Documents {
		out.Documents = append(out.Documents, &appv1.KbSearchCandidate{Ref: d.Ref, Title: d.Title, Summary: d.Summary})
	}
	return connect.NewResponse(out), nil
}

func (s *Service) GetKbSearchPassages(ctx context.Context, req *connect.Request[appv1.GetKbSearchPassagesRequest]) (*connect.Response[appv1.GetKbSearchPassagesResponse], error) {
	if len(req.Msg.GetWorkId()) > maxWorkIDLen || len(req.Msg.GetRefs()) > 3 {
		return nil, invalid("invalid work_id or more than 3 refs")
	}
	for _, r := range req.Msg.GetRefs() {
		if len(r) > maxRefLen {
			return nil, invalid("invalid ref")
		}
	}
	machine, err := s.kbReader(ctx, req)
	if err != nil {
		return nil, err
	}
	found, err := s.cfg.KBSearches.Passages(ctx, machine.UserID, machine.ID, req.Msg.GetWorkId(), req.Msg.GetRefs())
	if err != nil {
		return nil, s.kbSearchError(ctx, req.Spec().Procedure, err)
	}
	out := &appv1.GetKbSearchPassagesResponse{}
	for _, p := range found {
		out.Passages = append(out.Passages, &appv1.KbSearchPassage{Ref: p.Ref, Title: p.Title, Heading: p.Heading, Text: p.Text})
	}
	return connect.NewResponse(out), nil
}

func (s *Service) PutKbSearchResult(ctx context.Context, req *connect.Request[appv1.PutKbSearchResultRequest]) (*connect.Response[appv1.PutKbSearchResultResponse], error) {
	if len(req.Msg.GetWorkId()) > maxWorkIDLen || len(req.Msg.GetHits()) > maxHitsPut {
		return nil, invalid("invalid work_id or too many hits")
	}
	hits := make([]kbmeaning.Hit, 0, len(req.Msg.GetHits()))
	for _, h := range req.Msg.GetHits() {
		if len(h.GetRef()) > maxRefLen || !(h.GetRelevance() >= 0 && h.GetRelevance() <= 1) {
			return nil, invalid("invalid hit: a ref and a relevance from 0 to 1")
		}
		hits = append(hits, kbmeaning.Hit{Ref: h.GetRef(), Relevance: h.GetRelevance()})
	}
	machine, err := s.kbReader(ctx, req)
	if err != nil {
		return nil, err
	}
	if err := s.cfg.KBSearches.Put(machine.ID, req.Msg.GetWorkId(), hits, req.Msg.GetFailed()); err != nil {
		return nil, s.kbSearchError(ctx, req.Spec().Procedure, err)
	}
	return connect.NewResponse(&appv1.PutKbSearchResultResponse{}), nil
}

// kbMachine authenticates a live machine for a search by meaning and
// applies the budget rule of the call.
func (s *Service) kbMachine(ctx context.Context, req connect.AnyRequest, rule ratelimit.Rule, key string) (store.AuthenticatedMachine, error) {
	if s.cfg.KBSearches == nil {
		return store.AuthenticatedMachine{}, connect.NewError(connect.CodeFailedPrecondition, errors.New("kb_disabled: the knowledge base is not turned on"))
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

// kbReader is kbMachine plus the owner's access token: of the chat's
// resource, held by tunelo-agent for the machine's owner, with kb:read.
// A machine whose sign-in lacks kb:read ends its owner's waiting search
// as no_permission, so the web says why instead of waiting.
func (s *Service) kbReader(ctx context.Context, req connect.AnyRequest) (store.AuthenticatedMachine, error) {
	machine, err := s.kbMachine(ctx, req, limitKBReads, "kbread")
	if err != nil {
		return machine, err
	}
	raw := req.Header().Get(accountTokenHeader)
	if raw == "" {
		return machine, s.authFailed(req, "invalid_token: send the account's access token in "+accountTokenHeader+"; run tunelo login")
	}
	tok, err := s.tokens.VerifyAccessToken(ctx, raw, s.cfg.Resource)
	if errors.Is(err, auth.ErrIdPUnavailable) {
		return machine, connect.NewError(connect.CodeUnavailable, errors.New("auth_unavailable: sign-in is not available yet; retry shortly"))
	}
	if err != nil {
		return machine, s.authFailed(req, "invalid_token: the access token is invalid or expired; run tunelo login")
	}
	if tok.Subject != machine.OwnerSub {
		return machine, connect.NewError(connect.CodePermissionDenied, errors.New("wrong_account: the token is not of the machine's owner"))
	}
	if tok.ClientID != agentClientID || !tok.HasScope(kbReadScope) {
		s.cfg.KBSearches.Refuse(machine.UserID)
		return machine, connect.NewError(connect.CodePermissionDenied, errors.New("insufficient_scope: the token lacks kb:read; update tunelo and run tunelo login"))
	}
	return machine, nil
}

func (s *Service) kbSearchError(ctx context.Context, procedure string, err error) error {
	switch {
	case errors.Is(err, kbmeaning.ErrWorkNotFound):
		return connect.NewError(connect.CodeNotFound, errors.New("work_not_found: the search is not this machine's, finished or out of time"))
	case errors.Is(err, kbmeaning.ErrInvalid):
		return invalid(err.Error())
	}
	return s.internal(ctx, procedure, err)
}
