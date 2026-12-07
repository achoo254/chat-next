package machineapi

import (
	"context"
	"errors"
	"fmt"
	"strconv"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/intelbot"
	"app.local/server/internal/ratelimit"
	"app.local/server/internal/store"
	"connectrpc.com/connect"
)

// «Nhờ AI đối chiếu» of the «Tình báo» bot (ADR 0044): the owner's reader
// machine takes the jobs that name it and posts each result back. The
// rules (which machine, the lease, the status message) live in package
// intelbot; this file authenticates the machine and applies its budget.
// Neither the item nor the result reaches a log.

// IntelTriager serves the machine side of the checks (intelbot.Service).
type IntelTriager interface {
	ClaimTriage(ctx context.Context, owner, machineID int64) (intelbot.TriageWork, bool, error)
	FinishTriage(ctx context.Context, owner, machineID, jobID int64, result string, failed bool) error
}

var (
	// limitTriageClaims bounds the job reads of one machine (every 30 s).
	limitTriageClaims = ratelimit.Rule{Rate: 0.1, Burst: 20}
	// limitTriagePosts bounds the results one machine posts.
	limitTriagePosts = ratelimit.Rule{Rate: 0.05, Burst: 20}
)

// triageMachine authenticates a live machine for the checks and applies
// the budget rule of the call.
func (s *Service) triageMachine(ctx context.Context, req connect.AnyRequest, rule ratelimit.Rule, key string) (store.AuthenticatedMachine, error) {
	if s.cfg.IntelTriage == nil {
		return store.AuthenticatedMachine{}, connect.NewError(connect.CodeFailedPrecondition, errors.New("intel_triage_disabled: the intelligence bot is not running"))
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

func (s *Service) ClaimIntelTriage(ctx context.Context, req *connect.Request[appv1.ClaimIntelTriageRequest]) (*connect.Response[appv1.ClaimIntelTriageResponse], error) {
	machine, err := s.triageMachine(ctx, req, limitTriageClaims, "triageclaim")
	if err != nil {
		return nil, err
	}
	work, ok, err := s.cfg.IntelTriage.ClaimTriage(ctx, machine.UserID, machine.ID)
	if err != nil {
		return nil, s.internal(ctx, req.Spec().Procedure, err)
	}
	out := &appv1.ClaimIntelTriageResponse{}
	if !ok {
		return connect.NewResponse(out), nil
	}
	s.logger.Info("intel triage job taken", "machine_id", machine.ID, "user_id", machine.UserID, "job_id", work.JobID, "kind", work.Kind)
	out.JobId, out.ItemKind, out.Item, out.Guide, out.Notice, out.Language = work.JobID, work.Kind, work.Item, work.Guide, work.Notice, work.Language
	out.LeaseMs = int32(work.Lease.Milliseconds())
	return connect.NewResponse(out), nil
}

func (s *Service) PostIntelTriage(ctx context.Context, req *connect.Request[appv1.PostIntelTriageRequest]) (*connect.Response[appv1.PostIntelTriageResponse], error) {
	machine, err := s.triageMachine(ctx, req, limitTriagePosts, "triagepost")
	if err != nil {
		return nil, err
	}
	m := req.Msg
	if m.GetJobId() <= 0 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("triage_invalid: job_id must be a positive integer"))
	}
	err = s.cfg.IntelTriage.FinishTriage(ctx, machine.UserID, machine.ID, m.GetJobId(), m.GetResult(), m.GetFailed())
	switch {
	case errors.Is(err, intelbot.ErrTriageNotFound):
		return nil, connect.NewError(connect.CodeNotFound, errors.New("triage_not_found: no job of this machine waits for this result"))
	case errors.Is(err, intelbot.ErrTriageInvalid):
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("triage_invalid: %w", err))
	case err != nil:
		return nil, s.internal(ctx, req.Spec().Procedure, err)
	}
	s.logger.Info("intel triage job finished", "machine_id", machine.ID, "user_id", machine.UserID, "job_id", m.GetJobId(), "failed", m.GetFailed())
	return connect.NewResponse(&appv1.PostIntelTriageResponse{}), nil
}
