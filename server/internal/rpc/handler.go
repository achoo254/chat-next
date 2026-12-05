// Package rpc serves the Connect services of the client protocol. The
// handler is mounted under /rpc (http.StripPrefix), so procedures live at
// /rpc/app.v1.<Service>/<Method>.
package rpc

import (
	"errors"
	"log/slog"
	"net/http"

	"app.local/server/gen/app/v1/appv1connect"
	"app.local/server/internal/auth"
	"app.local/server/internal/botadmin"
	"app.local/server/internal/botupdates"
	"app.local/server/internal/bridge/engine"
	"app.local/server/internal/chat"
	"app.local/server/internal/hooks"
	"app.local/server/internal/intel"
	"app.local/server/internal/kb"
	"app.local/server/internal/kbmeaning"
	"app.local/server/internal/keyproof"
	"app.local/server/internal/media"
	"app.local/server/internal/metrics"
	"app.local/server/internal/miniapp"
	"app.local/server/internal/privacy"
	"app.local/server/internal/push"
	"app.local/server/internal/replyassist"
	"app.local/server/internal/store"
	"connectrpc.com/connect"
)

// maxRequestBytes bounds a request message.
const maxRequestBytes = 1 << 20

var (
	errMediaDisabled = errors.New("media_disabled: media storage is not configured")
	errBadURLBatch   = errors.New("requests must hold 1 to 100 files")
)

// Deps are the collaborators of the services.
type Deps struct {
	Store    *store.Store
	IdP      *auth.IdP
	Sessions *auth.Sessions
	Origins  *auth.Origins
	// SignIn runs native sign-in (ExchangeNativeCode) with the web
	// callback's checks and sign-up limits.
	SignIn *auth.Routes
	Chat   *chat.Service
	Hooks  *hooks.Service
	// Bots manages bots (BotAdminService, GetBotInfo); BotUpdates carries
	// button presses to bots and their answers back.
	Bots       *botadmin.Service
	BotUpdates *botupdates.Service
	// MiniApp signs the init data of Mini Apps (BotsService.OpenMiniApp).
	MiniApp *miniapp.Signer
	// Media is nil when no storage is configured.
	Media *media.Service
	// Push holds the sessions' Web Push registrations (PushService).
	Push *push.Service
	// Privacy runs data exports and account deletion (PrivacyService).
	Privacy *privacy.Service
	// Feedback answers feedback through the tenant's assistant bot; nil
	// when the assistant is off (ReplyFeedback then fails).
	Feedback FeedbackReplier
	// Announcer sends operators' announcements through the assistant bot;
	// nil when the assistant is off (the announcement calls then fail).
	Announcer Announcer
	// TakedownNotifier tells a document's owner of a takedown (the
	// assistant; nil when it is off).
	TakedownNotifier TakedownNotifier
	// KeyProofs makes and checks the device key challenges
	// (MachinesService.RegisterDevice).
	KeyProofs *keyproof.Issuer
	// MachineGrants revokes the IdP grant of a removed machine.
	MachineGrants MachineGrants
	// Bridge is the Chat Bridge engine; nil when the bridge is off
	// (BridgeService then answers bridge_disabled).
	Bridge *engine.Engine
	// Replies serves ReplyAssistantService; nil leaves it unserved.
	Replies    *replyassist.Service
	TenantID   string
	TenantName string
	Logger     *slog.Logger

	// KB is the knowledge base; nil when KB_ENABLED is off (KbService then
	// answers kb_disabled). KBTransfers signs its file URLs; nil when the
	// server keeps no media.
	KB *kb.Service
	// KBMeaning runs searches by meaning on the user's machine; nil with KB.
	KBMeaning   *kbmeaning.Coordinator
	KBTransfers *KBTransfers
	// KBOfficeOrigin is the Office editor the web app embeds (GetKbStatus);
	// empty when none is configured.
	KBOfficeOrigin string
	// KBShareOrigin is the share site (GetKbStatus); empty while it is off.
	KBShareOrigin string

	// Metrics holds the metric boards; nil when METRICS_ENABLED is off
	// (MetricsService then answers metrics_disabled).
	Metrics *metrics.Service

	// Intel holds the security news; nil when INTEL_ENABLED is off
	// (IntelService then answers intel_disabled).
	Intel *intel.Service
}

// compressMinBytes: smaller answers go out uncompressed.
const compressMinBytes = 1024

// NewHandler returns the Connect handler for AuthService, UsersService,
// ConfigService, ChatsService, MessagesService, UpdatesService,
// ModerationService, IntegrationsService, MediaService, SearchService,
// BotsService, BotAdminService, PushService, FeedbackService, PrivacyService, MachinesService, AgentProjectsService, AdvisorService, BridgeService, ReplyAssistantService, KbService, MetricsService and IntelService. Every call passes the Origin check, the id-contract check
// on request and response, and (except public procedures) the session check.
func NewHandler(d Deps) (http.Handler, error) {
	if d.Chat == nil || d.Hooks == nil || d.Bots == nil || d.BotUpdates == nil || d.MiniApp == nil || d.Push == nil || d.Privacy == nil || d.SignIn == nil {
		return nil, errors.New("rpc: chat, hooks, bot, Mini App, push, privacy and sign-in services are required")
	}
	if d.KeyProofs == nil || d.MachineGrants == nil || d.Sessions == nil {
		return nil, errors.New("rpc: sessions, key proofs and machine grants are required")
	}
	var uploadMax int64
	if d.Media != nil {
		uploadMax = d.Media.Config().UploadMaxBytes
	}
	appConfig, err := newAppConfig(uploadMax)
	if err != nil {
		return nil, err
	}
	opts := []connect.HandlerOption{
		connect.WithInterceptors(
			originInterceptor(d.Origins),
			idsInterceptor(d.Logger),
			authInterceptor(d.Sessions, d.Origins, d.Logger),
		),
		connect.WithReadMaxBytes(maxRequestBytes),
		// Most answers are a few hundred bytes: gzip costs more CPU than it
		// saves there (about 7% of the api's CPU under load).
		connect.WithCompressMinBytes(compressMinBytes),
	}
	shared := NewInProcess(d)
	mux := http.NewServeMux()
	mux.Handle(appv1connect.NewAuthServiceHandler(&authService{
		idp: d.IdP, sessions: d.Sessions, signIn: d.SignIn,
		tenantName: d.TenantName, logger: d.Logger,
	}, opts...))
	mux.Handle(appv1connect.NewUsersServiceHandler(shared.Users, opts...))
	mux.Handle(appv1connect.NewConfigServiceHandler(&configService{config: appConfig}, opts...))
	mux.Handle(appv1connect.NewChatsServiceHandler(shared.Chats, opts...))
	mux.Handle(appv1connect.NewMessagesServiceHandler(shared.Messages, opts...))
	mux.Handle(appv1connect.NewUpdatesServiceHandler(&updatesService{chat: d.Chat, logger: d.Logger}, opts...))
	mux.Handle(appv1connect.NewModerationServiceHandler(&moderationService{chat: d.Chat, feedback: d.Feedback, announcer: d.Announcer, kb: d.KB, takedownNotifier: d.TakedownNotifier, logger: d.Logger}, opts...))
	mux.Handle(appv1connect.NewIntegrationsServiceHandler(shared.Integrations, opts...))
	mux.Handle(appv1connect.NewMediaServiceHandler(&mediaService{media: d.Media, chat: d.Chat, logger: d.Logger}, opts...))
	mux.Handle(appv1connect.NewSearchServiceHandler(shared.Search, opts...))
	mux.Handle(appv1connect.NewBotsServiceHandler(&botsService{chat: d.Chat, bots: d.Bots, updates: d.BotUpdates, miniApp: d.MiniApp, logger: d.Logger}, opts...))
	mux.Handle(appv1connect.NewBotAdminServiceHandler(shared.BotAdmin, opts...))
	mux.Handle(appv1connect.NewPushServiceHandler(&pushService{push: d.Push, logger: d.Logger}, opts...))
	mux.Handle(appv1connect.NewFeedbackServiceHandler(&feedbackService{chat: d.Chat, logger: d.Logger}, opts...))
	mux.Handle(appv1connect.NewPrivacyServiceHandler(&privacyService{privacy: d.Privacy, logger: d.Logger}, opts...))
	mux.Handle(appv1connect.NewMachinesServiceHandler(&machinesService{
		store: d.Store, sessions: d.Sessions, notifier: d.Push, keyProofs: d.KeyProofs, grants: d.MachineGrants,
		tenantID: d.TenantID, logger: d.Logger,
	}, opts...))
	mux.Handle(appv1connect.NewAgentProjectsServiceHandler(&agentProjectsService{
		store: d.Store, announce: d.Chat, tenantID: d.TenantID, logger: d.Logger,
	}, opts...))
	mux.Handle(appv1connect.NewAdvisorServiceHandler(&advisorService{chat: d.Chat, logger: d.Logger}, opts...))
	mux.Handle(appv1connect.NewBridgeServiceHandler(&bridgeService{engine: d.Bridge, logger: d.Logger}, opts...))
	mux.Handle(appv1connect.NewKbServiceHandler(&kbService{kb: d.KB, meaning: d.KBMeaning, transfers: d.KBTransfers, officeOrigin: d.KBOfficeOrigin, shareOrigin: d.KBShareOrigin, logger: d.Logger}, opts...))
	mux.Handle(appv1connect.NewMetricsServiceHandler(&metricsService{metrics: d.Metrics, logger: d.Logger}, opts...))
	mux.Handle(appv1connect.NewIntelServiceHandler(&intelService{intel: d.Intel, logger: d.Logger}, opts...))
	if d.Replies != nil {
		mux.Handle(appv1connect.NewReplyAssistantServiceHandler(&replyAssistantService{replies: d.Replies, logger: d.Logger}, opts...))
	}
	return mux, nil
}
