// Package machineapi serves the calls of tunelo, the
// background process of "My machines" (ADR 0013), under /machine-api/ as the
// Connect service app.v1.MachineAgentService: GetMachineKeyChallenge and
// RegisterMachine (authenticated by an IdP access token of the owner, aud
// the chat's MCP resource, scope machines:write), Heartbeat,
// NotifyNeedsInput, UnregisterMachine, ListAlertsToTriage,
// SubmitAlertTriage, PostOpsReport, SetChatInboxLevel and the search by
// meaning of kb_search.go (by the machine secret in
// "Authorization: Bearer <secret>").
//
// It is mounted beside /rpc, not inside it: the agent sends no Origin and
// has no user session, so the Origin and session checks of /rpc do not
// apply. The machine secret reports the machine alive, asks for
// content-free pushes and reads the owner's trusted device keys (public
// keys, names and platforms); it reads no chat data. A machine proves it
// holds its key when it registers (package keyproof), so the key the
// directory lists to devices is the machine's own.
//
// A machine gets listed only with the machine tunnel Tunelo holds for its
// owner's account (MachineSubdomain), so the directory never points devices
// at a tunnel another account opened.
//
// Secrets and tokens never reach a log. Failed authentications are
// limited per client address (a valid secret is never refused by that
// limit); nginx also limits the paths, RegisterMachine per address and
// overall. A machine's "needs you" pushes go out at most once per
// notifyWindow: calls in between are merged into one push sent when the
// window ends, carrying the newest pending count.
package machineapi

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/gen/app/v1/appv1connect"
	"app.local/server/internal/auth"
	"app.local/server/internal/hooks"
	"app.local/server/internal/keyproof"
	"app.local/server/internal/protoids"
	"app.local/server/internal/push"
	"app.local/server/internal/ratelimit"
	"app.local/server/internal/store"
	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"
)

// Prefix is where the handler is mounted; procedures live at
// /machine-api/app.v1.MachineAgentService/<Method>.
const Prefix = "/machine-api/"

// MinAgentVersion is the oldest machine agent (tunelo) the server accepts:
// 3.3.0 names its AI in every request and keeps accounts per AI (ADR 0017),
// which the web requires. Older agents are told to run the install command
// again.
const MinAgentVersion = "3.3.0"

// MachinesScope is the scope an access token needs to register a machine;
// the IdP grants it to the tunelo-agent client only.
const MachinesScope = "machines:write"

// Limits and timings.
const (
	// maxRequestBytes is the app's own cap on a call's body; nginx keeps
	// every path at 16 KiB.
	maxRequestBytes = 96 << 10
	// notifyWindow: at most one push per machine in this time.
	notifyWindow = 30 * time.Second
	// notifyTimeout bounds queueing a merged push after its window.
	notifyTimeout = 5 * time.Second
	// opsReportTextMax bounds the text of one report, in characters.
	opsReportTextMax = 2000
	// sweepAbove: past this many machines the ended windows are forgotten.
	sweepAbove   = 256
	maxPending   = 1000
	maxTunnelLen = 256
)

var (
	// limitAuthFailures is the failed-authentication budget of one address.
	limitAuthFailures = ratelimit.Rule{Rate: 0.2, Burst: 20}
	// limitMachineCalls bounds the authenticated calls of one machine
	// (heartbeats every 60 s, notices when a session waits).
	limitMachineCalls = ratelimit.Rule{Rate: 1, Burst: 30}
	// limitAccountCalls bounds GetMachineKeyChallenge and RegisterMachine of
	// one IdP account (tunelo retries them at most once a minute per
	// machine).
	limitAccountCalls = ratelimit.Rule{Rate: 0.2, Burst: 20}

	osNames   = map[string]bool{"darwin": true, "win32": true, "linux": true}
	archNames = map[string]bool{"arm64": true, "x64": true}

	// Base64url without padding of 32 bytes.
	secretRE    = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
	sessionIDRE = regexp.MustCompile(`^[A-Za-z0-9_-]{0,64}$`)
	// providerIDRE: an agent's provider id; anything else is dropped, never refused.
	providerIDRE = regexp.MustCompile(`^[a-z0-9-]{1,32}$`)
	// A digest's day or week (its Monday), and a warning's account, window
	// and reset time.
	reportDayRE   = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}$`)
	reportQuotaRE = regexp.MustCompile(`^[0-9a-f]{16}:(5h|7d|7dpace):[0-9]{1,12}$`)
	versionRE     = regexp.MustCompile(`^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})(-[0-9A-Za-z.-]{1,16})?$`)
)

// Notifier sends a machine's notice to its owner's devices (push.Service).
type Notifier interface {
	NotifyUser(ctx context.Context, userID int64, n push.MachineNotice) (int, error)
}

// TokenVerifier checks IdP access tokens offline (auth.IdP).
type TokenVerifier interface {
	VerifyAccessToken(ctx context.Context, raw, audience string) (auth.AccessToken, error)
}

// AlertTriager keeps the alerts of the operators' group that wait for a
// level (hooks.Service): a machine of an operator has Jev level them with
// the account's TypeSafe key, which never reaches the server.
type AlertTriager interface {
	AlertsToTriage(ctx context.Context, userID int64) ([]hooks.WaitingAlert, error)
	SubmitAlertLevel(ctx context.Context, userID, id int64, level hooks.Level, sure float64) (bool, error)
}

// OpsReporter posts the reports machines of an operator write from their
// usage ledger into the operators' group (hooks.Service).
type OpsReporter interface {
	PostOpsReport(ctx context.Context, r hooks.OpsReport) (bool, error)
}

// GrantRevoker revokes the IdP grants of removed machines
// (agentgrant.Revoker); Kick asks it to work now.
type GrantRevoker interface {
	Kick()
}

// Config holds the tenant settings.
type Config struct {
	TenantID string
	// TenantDomain is the tenant's domain: tunnel addresses may be
	// wss://<subdomain>.tunnel.<TenantDomain>.
	TenantDomain string
	// TunnelDomain (optional) is the brand's own tunnel domain: tunnel
	// addresses may also be wss://<subdomain>.<TunnelDomain>.
	TunnelDomain string
	// Resource is the audience the owner's access tokens must carry: the
	// chat's MCP resource, CHAT_PUBLIC_URL + "/mcp" (tunelo's one sign-in
	// asks the IdP for it).
	Resource string
	// AdmitNewUser takes a new-account token for the caller's address, as
	// a web sign-in does (auth.Routes.AdmitSignup); nil admits everyone.
	AdmitNewUser func(ip string) bool
	// KeyProofs makes and checks the machine key challenges.
	KeyProofs *keyproof.Issuer
	// Grants revokes the IdP grant of a machine that unregisters.
	Grants GrantRevoker
	// Alerts serves ListAlertsToTriage and SubmitAlertTriage; nil answers
	// them unimplemented.
	Alerts AlertTriager
	// Reports serves PostOpsReport; nil answers it unimplemented.
	Reports OpsReporter
	// Inbox serves SetChatInboxLevel (inbox_level.go); nil answers it
	// unimplemented and no machine is told to level chats.
	Inbox InboxLeveler
	// KBSearches serves WaitForKbWork, ClaimKbSearch, GetKbSearchPassages
	// and PutKbSearchResult (search by meaning); nil while the knowledge
	// base is off.
	KBSearches KBSearches
}

// Service is the handler of MachineAgentService.
type Service struct {
	appv1connect.UnimplementedMachineAgentServiceHandler
	cfg      Config
	store    *store.Store
	tokens   TokenVerifier
	notifier Notifier
	// inboxPush is the notifier when it also sends "needs an answer"
	// pushes (push.Service does); nil sends none.
	inboxPush InboxNotifier
	limiter   ratelimit.Limiter
	logger    *slog.Logger
	tunnelRE  *regexp.Regexp
	// tunnelDomains are the domains a machine tunnel may be under.
	tunnelDomains []string
	now           func() time.Time
	// after runs f after d (time.AfterFunc; tests run it by hand).
	after func(d time.Duration, f func()) stopper

	mu      sync.Mutex
	notices map[int64]*noticeState
	closed  bool
}

// noticeState is the push window of one machine.
type noticeState struct {
	// sent is when the machine's last push went out.
	sent time.Time
	// next is the merged notice waiting for the window to end, sent by
	// timer.
	next  *push.MachineNotice
	timer stopper
}

// stopper is a pending timer.
type stopper interface{ Stop() bool }

// New returns the service; serve Handler at Prefix and Close it at shutdown.
func New(cfg Config, st *store.Store, tokens TokenVerifier, notifier Notifier, limiter ratelimit.Limiter, logger *slog.Logger) (*Service, error) {
	if st == nil || tokens == nil || notifier == nil || limiter == nil || logger == nil {
		return nil, errors.New("machineapi: missing dependency")
	}
	if cfg.TenantID == "" || cfg.TenantDomain == "" || cfg.Resource == "" || cfg.KeyProofs == nil || cfg.Grants == nil {
		return nil, errors.New("machineapi: incomplete configuration")
	}
	domains := []string{"tunnel." + strings.ToLower(cfg.TenantDomain)}
	if d := strings.ToLower(cfg.TunnelDomain); d != "" && d != domains[0] {
		domains = append(domains, d)
	}
	quoted := make([]string, len(domains))
	for i, d := range domains {
		quoted[i] = regexp.QuoteMeta(d)
	}
	tunnelRE, err := regexp.Compile(`^wss://[a-z0-9-]+\.(?:` + strings.Join(quoted, "|") + `)/?$`)
	if err != nil {
		return nil, fmt.Errorf("machineapi: tunnel pattern: %w", err)
	}
	inboxPush, _ := notifier.(InboxNotifier)
	return &Service{
		cfg: cfg, store: st, tokens: tokens, notifier: notifier, inboxPush: inboxPush, limiter: limiter, logger: logger, tunnelRE: tunnelRE, tunnelDomains: domains, now: time.Now,
		after:   func(d time.Duration, f func()) stopper { return time.AfterFunc(d, f) },
		notices: map[int64]*noticeState{},
	}, nil
}

// Handler returns the Connect handler of the service, to mount at Prefix.
func (s *Service) Handler() http.Handler {
	path, h := appv1connect.NewMachineAgentServiceHandler(s,
		connect.WithInterceptors(idsInterceptor(s.logger)),
		connect.WithReadMaxBytes(maxRequestBytes))
	mux := http.NewServeMux()
	mux.Handle(path, h)
	return http.StripPrefix(strings.TrimSuffix(Prefix, "/"), mux)
}

// Close stops the pending merged pushes; later notices are dropped.
func (s *Service) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed = true
	for _, st := range s.notices {
		if st.timer != nil {
			st.timer.Stop()
		}
	}
	s.notices = map[int64]*noticeState{}
}

// ----------------------------------------------------------------- calls

func (s *Service) GetMachineKeyChallenge(ctx context.Context, req *connect.Request[appv1.GetMachineKeyChallengeRequest]) (*connect.Response[appv1.GetMachineKeyChallengeResponse], error) {
	if _, err := s.owner(ctx, req); err != nil {
		return nil, err
	}
	c, err := s.cfg.KeyProofs.Challenge(keyproof.Machine)
	if err != nil {
		return nil, s.internal(ctx, req.Spec().Procedure, err)
	}
	return connect.NewResponse(&appv1.GetMachineKeyChallengeResponse{Challenge: c}), nil
}

func (s *Service) RegisterMachine(ctx context.Context, req *connect.Request[appv1.RegisterMachineRequest]) (*connect.Response[appv1.RegisterMachineResponse], error) {
	tok, err := s.owner(ctx, req)
	if err != nil {
		return nil, err
	}
	m := req.Msg
	name, ok := store.CleanMachineName(m.GetName())
	if !ok {
		return nil, invalid("name must be 1 to 64 characters without control characters")
	}
	if !osNames[m.GetOs()] || !archNames[m.GetArch()] {
		return nil, invalid("os must be darwin, win32 or linux and arch arm64 or x64")
	}
	if err := checkVersion(m.GetAgentVersion()); err != nil {
		return nil, err
	}
	if len(m.GetPublicKey()) != store.MachineKeyLen {
		return nil, invalid("public_key must be 32 bytes")
	}
	if err := s.cfg.KeyProofs.Verify(keyproof.Machine, m.GetPublicKey(), m.GetProof()); err != nil {
		return nil, connect.NewError(connect.CodePermissionDenied,
			errors.New("bad_key_proof: the proof of the machine key does not check or its challenge expired; get a new challenge"))
	}
	// An account that never opened the chat gets its user now (not
	// findable until its first web sign-in), admitted as a web sign-up is.
	ip := auth.ClientIP(req.Peer().Addr, req.Header())
	user, err := s.store.UpsertPendingIdPUser(ctx, s.cfg.TenantID, tok.Subject, func() bool {
		return s.cfg.AdmitNewUser == nil || s.cfg.AdmitNewUser(ip)
	})
	if errors.Is(err, store.ErrSignupLimited) {
		return nil, errNoChatAccount()
	}
	if err != nil {
		return nil, s.internal(ctx, req.Spec().Procedure, err)
	}
	if tok.GrantID == "" {
		// The machine still registers; removing it cannot revoke its sign-in.
		s.logger.Warn("machine token names no grant", "user_id", user.ID, "client_id", tok.ClientID)
	}
	machine, secret, err := s.store.RegisterMachine(ctx, s.cfg.TenantID, user.ID, store.NewMachine{
		Name: name, OS: m.GetOs(), Arch: m.GetArch(), AgentVersion: m.GetAgentVersion(), PublicKey: m.GetPublicKey(),
		GrantID: tok.GrantID,
	})
	switch {
	case errors.Is(err, store.ErrNotFound):
		// An erased account, or erased in between.
		return nil, errNoChatAccount()
	case errors.Is(err, store.ErrTooManyMachines):
		return nil, connect.NewError(connect.CodeResourceExhausted,
			fmt.Errorf("too_many_machines: an account has at most %d machines; remove one first", store.MaxMachines))
	case err != nil:
		return nil, s.internal(ctx, req.Spec().Procedure, err)
	}
	s.logger.Info("machine registered", "machine_id", machine.ID, "user_id", machine.UserID, "os", machine.OS,
		"arch", machine.Arch, "agent_version", machine.AgentVersion, "client_id", tok.ClientID)
	return connect.NewResponse(&appv1.RegisterMachineResponse{MachineId: machine.ID, MachineSecret: secret}), nil
}

func (s *Service) UnregisterMachine(ctx context.Context, req *connect.Request[appv1.UnregisterMachineRequest]) (*connect.Response[appv1.UnregisterMachineResponse], error) {
	machine, err := s.authenticate(ctx, req)
	if err != nil {
		return nil, err
	}
	if !machine.Revoked {
		err := s.store.RevokeMachine(ctx, s.cfg.TenantID, machine.UserID, machine.ID)
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			return nil, s.internal(ctx, req.Spec().Procedure, err)
		}
		s.logger.Info("machine unregistered itself", "machine_id", machine.ID, "user_id", machine.UserID)
	}
	s.cfg.Grants.Kick()
	return connect.NewResponse(&appv1.UnregisterMachineResponse{}), nil
}

func (s *Service) Heartbeat(ctx context.Context, req *connect.Request[appv1.HeartbeatRequest]) (*connect.Response[appv1.HeartbeatResponse], error) {
	machine, err := s.authenticate(ctx, req)
	if err != nil {
		return nil, err
	}
	if machine.Revoked {
		return connect.NewResponse(&appv1.HeartbeatResponse{Revoked: true, MinAgentVersion: MinAgentVersion}), nil
	}
	m := req.Msg
	if err := checkVersion(m.GetAgentVersion()); err != nil {
		return nil, err
	}
	tunnel := m.GetTunnelUrl()
	if tunnel != "" && (len(tunnel) > maxTunnelLen || !s.tunnelRE.MatchString(tunnel)) {
		return nil, invalid("tunnel_url must be wss://<subdomain>." + strings.Join(s.tunnelDomains, " or wss://<subdomain>."))
	}
	tunnel = strings.TrimSuffix(tunnel, "/")
	// A tunnel of another account is never listed, but the machine stays
	// alive and still learns its trusted devices.
	refused := tunnel != "" && machine.Claimed && !s.isMachineTunnel(machine, tunnel)
	if refused {
		s.logger.Warn("heartbeat with a tunnel of another account", "machine_id", machine.ID)
		tunnel = ""
	}
	connected := m.GetConnectedDeviceKeys()
	if len(connected) > store.MaxConnectedDeviceKeys {
		return nil, invalid(fmt.Sprintf("connected_device_keys holds at most %d keys", store.MaxConnectedDeviceKeys))
	}
	for _, k := range connected {
		if len(k) != store.MachineKeyLen {
			return nil, invalid("connected_device_keys must be 32 bytes each")
		}
	}
	serviceUser := m.GetServiceUser()
	if utf8.RuneCountInString(serviceUser) > store.MaxServiceUserLen || !utf8.ValidString(serviceUser) || strings.IndexFunc(serviceUser, unicode.IsControl) >= 0 {
		return nil, invalid(fmt.Sprintf("service_user must be at most %d printable characters", store.MaxServiceUserLen))
	}
	devices, err := s.store.MachineHeartbeat(ctx, s.cfg.TenantID, machine.ID, tunnel, m.GetAgentVersion(), serviceUser, connected)
	if errors.Is(err, store.ErrNotFound) {
		// Revoked between authentication and the update.
		return connect.NewResponse(&appv1.HeartbeatResponse{Revoked: true, MinAgentVersion: MinAgentVersion}), nil
	}
	if err != nil {
		return nil, s.internal(ctx, req.Spec().Procedure, err)
	}
	if m.GetWorkCredentials() != machine.WorkCredentials {
		if err := s.store.SetMachineWorkCredentials(ctx, s.cfg.TenantID, machine.ID, m.GetWorkCredentials()); err != nil {
			return nil, s.internal(ctx, req.Spec().Procedure, err)
		}
	}
	trusted := make([]*appv1.TrustedDevice, len(devices))
	for i, d := range devices {
		trusted[i] = &appv1.TrustedDevice{PublicKey: d.PublicKey, Name: d.Name, Platform: d.Platform, CreatedAt: d.CreatedAt.Unix()}
	}
	// The other machines of the account (ADR 0048). A failed read fails the
	// beat: the machine keeps the list it stored, never an empty one.
	siblings, err := s.store.SiblingMachines(ctx, s.cfg.TenantID, machine.UserID, machine.ID)
	if err != nil {
		return nil, s.internal(ctx, req.Spec().Procedure, err)
	}
	listed := make([]*appv1.SiblingMachine, len(siblings))
	for i, o := range siblings {
		listed[i] = &appv1.SiblingMachine{Id: o.ID, Name: o.Name, Os: o.OS, PublicKey: o.PublicKey, TunnelUrl: o.TunnelURL, ServiceUser: o.ServiceUser}
	}
	// Whether this machine levels its owner's chats; a failed read only
	// leaves it off until the next heartbeat.
	inbox := false
	var inboxSince int64
	if s.cfg.Inbox != nil {
		var since time.Time
		if inbox, since, err = s.inboxTriage(ctx, machine); err != nil {
			s.logger.Warn("inbox triage machine not read", "machine_id", machine.ID, "err", err)
			inbox = false
		} else if inbox && !since.IsZero() {
			inboxSince = since.Unix()
		}
	}
	return connect.NewResponse(&appv1.HeartbeatResponse{
		TrustedDevices: trusted, MinAgentVersion: MinAgentVersion, TunnelRefused: refused, InboxTriage: inbox,
		InboxTriageSince: inboxSince, SiblingMachines: listed,
	}), nil
}

func (s *Service) NotifyNeedsInput(ctx context.Context, req *connect.Request[appv1.NotifyNeedsInputRequest]) (*connect.Response[appv1.NotifyNeedsInputResponse], error) {
	machine, err := s.authenticate(ctx, req)
	if err != nil {
		return nil, err
	}
	if machine.Revoked {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("machine_revoked: the machine was removed from the account"))
	}
	m := req.Msg
	var kind string
	switch m.GetKind() {
	case appv1.NeedsInputKind_NEEDS_INPUT_KIND_APPROVAL:
		kind = push.MachineApproval
	case appv1.NeedsInputKind_NEEDS_INPUT_KIND_QUESTION:
		kind = push.MachineQuestion
	case appv1.NeedsInputKind_NEEDS_INPUT_KIND_USAGE_HINT:
		if m.GetPendingCount() != 1 || m.GetSessionId() != "" {
			return nil, invalid("USAGE_HINT takes pending_count 1 and no session_id")
		}
		// Not a request waiting for the user: sent at once, apart from the
		// merged "needs you" pushes, so it neither delays nor replaces one.
		s.notifyNow(machine.UserID, push.MachineNotice{
			MachineID: machine.ID, MachineName: machine.Name, Kind: push.MachineUsageHint, Pending: 1,
		})
		return connect.NewResponse(&appv1.NotifyNeedsInputResponse{}), nil
	case appv1.NeedsInputKind_NEEDS_INPUT_KIND_ADVISOR_ANSWER:
		if m.GetPendingCount() != 1 || m.GetSessionId() != "" {
			return nil, invalid("ADVISOR_ANSWER takes pending_count 1 and no session_id")
		}
		// An answer, not a request waiting for the user: sent at once, apart
		// from the merged "needs you" pushes.
		s.notifyNow(machine.UserID, push.MachineNotice{
			MachineID: machine.ID, MachineName: machine.Name, Kind: push.MachineAdvisorAnswer, Pending: 1,
		})
		return connect.NewResponse(&appv1.NotifyNeedsInputResponse{}), nil
	case appv1.NeedsInputKind_NEEDS_INPUT_KIND_MACHINE_KEY_CHANGED, appv1.NeedsInputKind_NEEDS_INPUT_KIND_MACHINE_SSH,
		appv1.NeedsInputKind_NEEDS_INPUT_KIND_SESSION_MESSAGE:
		pushKind := push.MachineKeyChanged
		session := ""
		if m.GetKind() == appv1.NeedsInputKind_NEEDS_INPUT_KIND_SESSION_MESSAGE {
			pushKind = push.MachineSessionMessage
			if m.GetPendingCount() < 1 || m.GetPendingCount() > maxPending || !sessionIDRE.MatchString(m.GetSessionId()) {
				return nil, invalid("SESSION_MESSAGE takes pending_count 1 to 1000 and a session_id of up to 64 characters of A-Z, a-z, 0-9, _ and -")
			}
			session = m.GetSessionId()
		} else if m.GetKind() == appv1.NeedsInputKind_NEEDS_INPUT_KIND_MACHINE_SSH {
			pushKind = push.MachineSSH
			if m.GetPendingCount() < 1 || m.GetPendingCount() > maxPending || m.GetSessionId() != "" {
				return nil, invalid("MACHINE_SSH takes pending_count 1 to 1000 and no session_id")
			}
		} else if m.GetPendingCount() != 1 || m.GetSessionId() != "" {
			return nil, invalid("MACHINE_KEY_CHANGED takes pending_count 1 and no session_id")
		}
		// The other machine must be one of the owner's live machines: the
		// push names it from the directory, never from what the machine says.
		siblings, err := s.store.SiblingMachines(ctx, s.cfg.TenantID, machine.UserID, machine.ID)
		if err != nil {
			return nil, s.internal(ctx, req.Spec().Procedure, err)
		}
		i := slices.IndexFunc(siblings, func(o store.Machine) bool { return o.ID == m.GetPeerMachineId() })
		if i < 0 {
			return nil, invalid("peer_machine_id must be another live machine of the account")
		}
		s.notifyNow(machine.UserID, push.MachineNotice{
			MachineID: machine.ID, MachineName: machine.Name, Kind: pushKind, Pending: int(m.GetPendingCount()),
			PeerID: siblings[i].ID, PeerName: siblings[i].Name, SessionID: session,
		})
		return connect.NewResponse(&appv1.NotifyNeedsInputResponse{}), nil
	default:
		return nil, invalid("kind must be APPROVAL, QUESTION, USAGE_HINT, ADVISOR_ANSWER, MACHINE_KEY_CHANGED, MACHINE_SSH or SESSION_MESSAGE")
	}
	if m.GetPendingCount() < 1 || m.GetPendingCount() > maxPending {
		return nil, invalid("pending_count must be 1 to 1000")
	}
	if !sessionIDRE.MatchString(m.GetSessionId()) {
		return nil, invalid("session_id must be up to 64 characters of A-Z, a-z, 0-9, _ and -")
	}
	provider := m.GetProviderId()
	if !providerIDRE.MatchString(provider) {
		provider = ""
	}
	s.notify(machine.UserID, push.MachineNotice{
		MachineID: machine.ID, MachineName: machine.Name, Kind: kind, Pending: int(m.GetPendingCount()),
		SessionID: m.GetSessionId(), Provider: provider,
	})
	return connect.NewResponse(&appv1.NotifyNeedsInputResponse{}), nil
}

// --------------------------------------------------------- alert triage

// alertLevels maps the wire levels to the hooks' ones.
var alertLevels = map[appv1.AlertLevel]hooks.Level{
	appv1.AlertLevel_ALERT_LEVEL_URGENT: hooks.LevelUrgent,
	appv1.AlertLevel_ALERT_LEVEL_WATCH:  hooks.LevelWatch,
	appv1.AlertLevel_ALERT_LEVEL_MINOR:  hooks.LevelMinor,
}

// operatorMachine authenticates a live machine for the alert triage calls.
func (s *Service) operatorMachine(ctx context.Context, req connect.AnyRequest) (store.AuthenticatedMachine, error) {
	if s.cfg.Alerts == nil {
		return store.AuthenticatedMachine{}, connect.NewError(connect.CodeUnimplemented, errors.New("alert triage is not served"))
	}
	return s.liveMachine(ctx, req)
}

// liveMachine authenticates a machine that was not removed.
func (s *Service) liveMachine(ctx context.Context, req connect.AnyRequest) (store.AuthenticatedMachine, error) {
	machine, err := s.authenticate(ctx, req)
	if err != nil {
		return machine, err
	}
	if machine.Revoked {
		return machine, connect.NewError(connect.CodePermissionDenied, errors.New("machine_revoked: the machine was removed from the account"))
	}
	return machine, nil
}

func (s *Service) triageError(ctx context.Context, procedure string, err error) error {
	if errors.Is(err, hooks.ErrNotOperator) {
		return connect.NewError(connect.CodePermissionDenied,
			errors.New("not_operator: only the owner of the operators' group levels its alerts"))
	}
	return s.internal(ctx, procedure, err)
}

func (s *Service) ListAlertsToTriage(ctx context.Context, req *connect.Request[appv1.ListAlertsToTriageRequest]) (*connect.Response[appv1.ListAlertsToTriageResponse], error) {
	machine, err := s.operatorMachine(ctx, req)
	if err != nil {
		return nil, err
	}
	list, err := s.cfg.Alerts.AlertsToTriage(ctx, machine.UserID)
	if err != nil {
		return nil, s.triageError(ctx, req.Spec().Procedure, err)
	}
	out := make([]*appv1.AlertToTriage, len(list))
	for i, w := range list {
		a := w.Alert
		out[i] = &appv1.AlertToTriage{Id: w.ID, Name: a.Name, Severity: a.Severity, Summary: a.Summary, Host: a.Host, App: a.App,
			Count: int32(min(a.Count, 1<<30))}
	}
	return connect.NewResponse(&appv1.ListAlertsToTriageResponse{Alerts: out}), nil
}

func (s *Service) SubmitAlertTriage(ctx context.Context, req *connect.Request[appv1.SubmitAlertTriageRequest]) (*connect.Response[appv1.SubmitAlertTriageResponse], error) {
	machine, err := s.operatorMachine(ctx, req)
	if err != nil {
		return nil, err
	}
	m := req.Msg
	level, ok := alertLevels[m.GetLevel()]
	if !ok {
		return nil, invalid("level must be URGENT, WATCH or MINOR")
	}
	// NaN fails both comparisons and is refused too.
	if p := m.GetProbability(); !(p >= 0 && p <= 1) {
		return nil, invalid("probability must be 0 to 1")
	}
	if m.GetId() <= 0 {
		return nil, invalid("id must be an alert of ListAlertsToTriage")
	}
	applied, err := s.cfg.Alerts.SubmitAlertLevel(ctx, machine.UserID, m.GetId(), level, m.GetProbability())
	if err != nil {
		return nil, s.triageError(ctx, req.Spec().Procedure, err)
	}
	return connect.NewResponse(&appv1.SubmitAlertTriageResponse{Applied: applied}), nil
}

// ---------------------------------------------------------- ops reports

var opsReportKinds = map[appv1.OpsReportKind]hooks.OpsReportKind{
	appv1.OpsReportKind_OPS_REPORT_KIND_DAILY:  hooks.OpsReportDaily,
	appv1.OpsReportKind_OPS_REPORT_KIND_WEEKLY: hooks.OpsReportWeekly,
	appv1.OpsReportKind_OPS_REPORT_KIND_QUOTA:  hooks.OpsReportQuota,
}

// checkReportText accepts 1 to opsReportTextMax characters of valid UTF-8
// without control characters other than a line break.
func checkReportText(text string) error {
	n := utf8.RuneCountInString(text)
	if !utf8.ValidString(text) || strings.TrimSpace(text) == "" || n > opsReportTextMax {
		return invalid(fmt.Sprintf("text must have 1 to %d characters", opsReportTextMax))
	}
	if strings.IndexFunc(text, func(r rune) bool { return r != '\n' && unicode.IsControl(r) }) >= 0 {
		return invalid("text must not hold control characters other than a line break")
	}
	return nil
}

func (s *Service) PostOpsReport(ctx context.Context, req *connect.Request[appv1.PostOpsReportRequest]) (*connect.Response[appv1.PostOpsReportResponse], error) {
	if s.cfg.Reports == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("ops reports are not served"))
	}
	machine, err := s.liveMachine(ctx, req)
	if err != nil {
		return nil, err
	}
	m := req.Msg
	kind, ok := opsReportKinds[m.GetKind()]
	if !ok {
		return nil, invalid("kind must be DAILY, WEEKLY or QUOTA")
	}
	if err := checkReportText(m.GetText()); err != nil {
		return nil, err
	}
	keyRE := reportDayRE
	if kind == hooks.OpsReportQuota {
		keyRE = reportQuotaRE
	}
	if !keyRE.MatchString(m.GetKey()) {
		return nil, invalid("key must be YYYY-MM-DD for a digest and <account>:<5h|7d|7dpace>:<resets> for a warning")
	}
	posted, err := s.cfg.Reports.PostOpsReport(ctx, hooks.OpsReport{
		UserID: machine.UserID, MachineID: machine.ID, Kind: kind, Text: m.GetText(), Key: m.GetKey(), Chosen: m.GetChosen(),
	})
	switch {
	case errors.Is(err, hooks.ErrNotOperator):
		return nil, connect.NewError(connect.CodePermissionDenied,
			errors.New("not_operator: only an operator's machine posts into the operators' group"))
	case errors.Is(err, hooks.ErrNoOpsGroup), connect.CodeOf(err) == connect.CodeNotFound:
		return nil, connect.NewError(connect.CodeFailedPrecondition,
			errors.New("no_ops_group: the operators' group is not there yet; retry later"))
	case errors.Is(err, hooks.ErrTooManyOpsReports):
		return nil, connect.NewError(connect.CodeResourceExhausted,
			errors.New("too_many_reports: a machine posts at most 10 reports in 24 hours"))
	case connect.CodeOf(err) == connect.CodeInvalidArgument:
		// The chat refused the text (longer than its messages, a bad mention).
		return nil, err
	case err != nil:
		return nil, s.internal(ctx, req.Spec().Procedure, err)
	}
	if posted {
		s.logger.Info("ops report posted", "machine_id", machine.ID, "kind", string(kind))
	}
	return connect.NewResponse(&appv1.PostOpsReportResponse{Posted: posted}), nil
}

// --------------------------------------------------------------- pushes

// notify sends n now when the machine's window is free, otherwise keeps it
// (replacing an earlier kept one) for the push at the window's end.
func (s *Service) notify(userID int64, n push.MachineNotice) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	now := s.now()
	st, ok := s.notices[n.MachineID]
	if !ok || now.Sub(st.sent) >= notifyWindow {
		if ok && st.timer != nil {
			// A merged push whose timer is late: this push replaces it.
			st.timer.Stop()
		}
		if len(s.notices) > sweepAbove {
			s.sweep(now)
		}
		s.notices[n.MachineID] = &noticeState{sent: now}
		s.mu.Unlock()
		s.send(context.Background(), userID, n)
		return
	}
	// Notices kept in one window that name different AIs push as "AI".
	if st.next != nil && st.next.Provider != n.Provider {
		n.Provider = ""
	}
	st.next = &n
	if st.timer == nil {
		st.timer = s.after(st.sent.Add(notifyWindow).Sub(now), func() { s.flush(userID, n.MachineID) })
	}
	s.mu.Unlock()
}

// notifyNow sends n at once, outside the machine's window.
func (s *Service) notifyNow(userID int64, n push.MachineNotice) {
	s.mu.Lock()
	closed := s.closed
	s.mu.Unlock()
	if !closed {
		s.send(context.Background(), userID, n)
	}
}

// flush sends the notice kept for the machine when its window ended.
func (s *Service) flush(userID, machineID int64) {
	s.mu.Lock()
	st, ok := s.notices[machineID]
	if !ok || s.closed || st.next == nil {
		s.mu.Unlock()
		return
	}
	n := *st.next
	st.next, st.timer, st.sent = nil, nil, s.now()
	s.mu.Unlock()
	s.send(context.Background(), userID, n)
}

// sweep forgets the windows that ended with nothing kept (under mu).
func (s *Service) sweep(now time.Time) {
	for id, st := range s.notices {
		if st.timer == nil && now.Sub(st.sent) >= notifyWindow {
			delete(s.notices, id)
		}
	}
}

func (s *Service) send(ctx context.Context, userID int64, n push.MachineNotice) {
	ctx, cancel := context.WithTimeout(ctx, notifyTimeout)
	defer cancel()
	n.At = s.now()
	if _, err := s.notifier.NotifyUser(ctx, userID, n); err != nil {
		s.logger.Warn("machine push failed", "machine_id", n.MachineID, "err", err)
	}
}

// ------------------------------------------------------------- helpers

// authenticate resolves the machine of the bearer secret, revoked or not,
// and applies its call budget.
func (s *Service) authenticate(ctx context.Context, req connect.AnyRequest) (store.AuthenticatedMachine, error) {
	secret, ok := bearer(req.Header().Get("Authorization"))
	if !ok || !secretRE.MatchString(secret) {
		return store.AuthenticatedMachine{}, s.authFailed(req, "missing or invalid machine secret (Authorization: Bearer <machine_secret>)")
	}
	machine, err := s.store.AuthenticateMachine(ctx, s.cfg.TenantID, secret)
	if errors.Is(err, store.ErrNotFound) {
		return store.AuthenticatedMachine{}, s.authFailed(req, "missing or invalid machine secret (Authorization: Bearer <machine_secret>)")
	}
	if err != nil {
		return store.AuthenticatedMachine{}, s.internal(ctx, req.Spec().Procedure, err)
	}
	if !s.limiter.Allow(limitMachineCalls, "machinecall:"+strconv.FormatInt(machine.ID, 10)) {
		return store.AuthenticatedMachine{}, connect.NewError(connect.CodeResourceExhausted, errors.New("rate_limited: too many calls; retry later"))
	}
	return machine, nil
}

// owner verifies the access token of the machine's owner (the bearer of
// GetMachineKeyChallenge and RegisterMachine): an IdP access token of the
// chat's resource carrying MachinesScope. It applies the account's call
// budget.
func (s *Service) owner(ctx context.Context, req connect.AnyRequest) (auth.AccessToken, error) {
	raw, ok := bearer(req.Header().Get("Authorization"))
	if !ok {
		return auth.AccessToken{}, s.authFailed(req, "invalid_token: send the account's access token (Authorization: Bearer <token>); run tunelo login")
	}
	tok, err := s.tokens.VerifyAccessToken(ctx, raw, s.cfg.Resource)
	if errors.Is(err, auth.ErrIdPUnavailable) {
		return auth.AccessToken{}, connect.NewError(connect.CodeUnavailable, errors.New("auth_unavailable: sign-in is not available yet; retry shortly"))
	}
	if err != nil {
		s.logger.Debug("machine owner token rejected", "err", err)
		return auth.AccessToken{}, s.authFailed(req, "invalid_token: the access token is invalid or expired; run tunelo login")
	}
	if !tok.HasScope(MachinesScope) {
		return auth.AccessToken{}, connect.NewError(connect.CodePermissionDenied,
			fmt.Errorf("insufficient_scope: the token lacks %s; update tunelo and run tunelo login", MachinesScope))
	}
	if !s.limiter.Allow(limitAccountCalls, "machineowner:"+tok.Subject) {
		return auth.AccessToken{}, connect.NewError(connect.CodeResourceExhausted, errors.New("rate_limited: too many calls; retry later"))
	}
	return tok, nil
}

// isMachineTunnel reports whether tunnel is the machine's own: its one
// subdomain, under any of the tunnel domains.
func (s *Service) isMachineTunnel(m store.AuthenticatedMachine, tunnel string) bool {
	sub := MachineSubdomain(m.OwnerSub, machineDeviceID(m.ID))
	for _, d := range s.tunnelDomains {
		if tunnel == "wss://"+sub+"."+d {
			return true
		}
	}
	return false
}

func errNoChatAccount() error {
	return connect.NewError(connect.CodeFailedPrecondition,
		errors.New("chat_account_missing: the chat cannot add this account yet; open the chat once, or wait, and the machine is added by itself"))
}

// authFailed counts a failed authentication of the caller's address: within
// the budget it answers unauthenticated with msg, beyond it
// resource_exhausted.
func (s *Service) authFailed(req connect.AnyRequest, msg string) error {
	ip := auth.ClientIP(req.Peer().Addr, req.Header())
	if !s.limiter.Allow(limitAuthFailures, "machineauth:"+ip) {
		return connect.NewError(connect.CodeResourceExhausted, errors.New("rate_limited: too many failed authentications; retry later"))
	}
	return connect.NewError(connect.CodeUnauthenticated, errors.New(msg))
}

func (s *Service) internal(ctx context.Context, procedure string, err error) error {
	if ctx.Err() != nil {
		return connect.NewError(connect.CodeCanceled, ctx.Err())
	}
	s.logger.Error("machine api call failed", "procedure", procedure, "err", err)
	return connect.NewError(connect.CodeInternal, errors.New("internal error"))
}

func invalid(msg string) error {
	return connect.NewError(connect.CodeInvalidArgument, errors.New(msg))
}

func bearer(header string) (string, bool) {
	scheme, token, ok := strings.Cut(header, " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return "", false
	}
	token = strings.TrimSpace(token)
	return token, token != ""
}

// checkVersion accepts a semantic version at or above MinAgentVersion
// (a pre-release counts as its release).
func checkVersion(v string) error {
	got, ok := parseVersion(v)
	if !ok {
		return invalid("agent_version must be a semantic version such as 3.0.0")
	}
	minimum, _ := parseVersion(MinAgentVersion)
	for i := range got {
		if got[i] != minimum[i] {
			if got[i] < minimum[i] {
				return connect.NewError(connect.CodeFailedPrecondition,
					fmt.Errorf("agent_update_required: tunelo %s or newer is required; run the install command on the chat's Machines page again", MinAgentVersion))
			}
			return nil
		}
	}
	return nil
}

func parseVersion(v string) ([3]int, bool) {
	var out [3]int
	m := versionRE.FindStringSubmatch(v)
	if m == nil {
		return out, false
	}
	for i := range out {
		n, err := strconv.Atoi(m[i+1])
		if err != nil {
			return out, false
		}
		out[i] = n
	}
	return out, true
}

// idsInterceptor enforces the JS safe-integer contract (ADR 0001) on the
// answers, as /rpc does.
func idsInterceptor(logger *slog.Logger) connect.UnaryInterceptorFunc {
	return func(next connect.UnaryFunc) connect.UnaryFunc {
		return func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
			resp, err := next(ctx, req)
			if err != nil || resp == nil {
				return resp, err
			}
			if msg, ok := resp.Any().(proto.Message); ok {
				if err := protoids.Check(msg); err != nil {
					logger.Error("response violates the id contract", "procedure", req.Spec().Procedure, "err", err)
					return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
				}
			}
			return resp, nil
		}
	}
}
