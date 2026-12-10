// Package api assembles the HTTP server of the api role: /healthz, the web
// sign-in routes under /auth, the Connect services under /rpc, the
// realtime WebSocket at /ws (the gateway runs inside the api process in
// stage 1), the incoming webhook endpoint POST /hook/... (in the same
// process, so a hook message reaches the in-memory gateway right after
// commit), the Bot API under /bot/v1/, the calls of tunelo under
// /machine-api/ and, on the media host only, media downloads and proxied
// upload parts.
package api

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/netip"
	"os/signal"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"app.local/server/internal/accountdeleted"
	"app.local/server/internal/accountnotice"
	"app.local/server/internal/agentgrant"
	"app.local/server/internal/archjoin"
	"app.local/server/internal/assistant"
	"app.local/server/internal/auth"
	"app.local/server/internal/botadmin"
	"app.local/server/internal/botapi"
	"app.local/server/internal/botbulk"
	"app.local/server/internal/botupdates"
	"app.local/server/internal/brand"
	"app.local/server/internal/bridge"
	bridgeengine "app.local/server/internal/bridge/engine"
	"app.local/server/internal/chat"
	"app.local/server/internal/chatmcp"
	"app.local/server/internal/config"
	"app.local/server/internal/gateway"
	"app.local/server/internal/hooks"
	"app.local/server/internal/intelbot"
	"app.local/server/internal/kb"
	"app.local/server/internal/kb/share"
	"app.local/server/internal/kbmeaning"
	"app.local/server/internal/keyproof"
	"app.local/server/internal/linkpreview"
	"app.local/server/internal/machineapi"
	"app.local/server/internal/media"
	"app.local/server/internal/metrics"
	"app.local/server/internal/miniapp"
	"app.local/server/internal/privacy"
	"app.local/server/internal/push"
	"app.local/server/internal/ratelimit"
	"app.local/server/internal/replyassist"
	"app.local/server/internal/rpc"
	"app.local/server/internal/safehttp"
	"app.local/server/internal/store"
	"app.local/server/internal/watch"
	"app.local/server/internal/webpush"
)

const (
	healthTimeout   = 2 * time.Second
	shutdownTimeout = 20 * time.Second
	// socketsTimeout bounds closing the realtime sockets at shutdown.
	socketsTimeout = 5 * time.Second
)

// App is the wired api role.
type App struct {
	Handler  http.Handler
	IdP      *auth.IdP
	Sessions *auth.Sessions
	Chat     *chat.Service
	Hooks    *hooks.Service
	// Media is nil when no storage is configured.
	Media *media.Service
	Hub   *gateway.Hub
	// BotAdmin manages bots; BotUpdates feeds the Bot API's getUpdates.
	BotAdmin   *botadmin.Service
	BotUpdates *botupdates.Service
	// Assistant is the tenant's official bot; nil when it could not be set
	// up (its username belongs to someone else).
	Assistant *assistant.Service
	// Push holds Web Push registrations and sends pushes (off without a
	// VAPID key).
	Push *push.Service
	// Privacy builds data exports and deletes accounts.
	Privacy *privacy.Service
	// Machines serves tunelo's calls (ADR 0013).
	Machines *machineapi.Service

	logger   *slog.Logger
	cancel   context.CancelFunc
	loops    sync.WaitGroup
	shutdown sync.Once
}

// Options adjust New for tests.
type Options struct {
	// LinkPreviewAllow replaces the public-address policy of the link
	// preview fetcher (tests reach a local page with it).
	LinkPreviewAllow func(netip.AddrPort) bool
	// MediaObjects replaces the S3 client (tests use an in-process fake).
	MediaObjects media.Objects
}

// New wires the api role on an open store and starts its background loops
// (Snowflake lease, outbox sweeper, maintenance, chat activity hints); stop
// them with Shutdown. The IdP is not discovered yet: call IdP.RunDiscovery
// (or IdP.Discover) before sign-in can work.
func New(ctx context.Context, cfg config.Config, st *store.Store, httpClient *http.Client, logger *slog.Logger, opts Options) (*App, error) {
	publicOrigin := cfg.PublicOrigin()
	idp := auth.NewIdP(auth.IdPConfig{
		Issuer:       cfg.OIDCIssuer,
		ClientID:     cfg.OIDCClientID,
		ClientSecret: cfg.OIDCClientSecret,
		RedirectURL:  publicOrigin + "/auth/callback",
		// One app for every tenant: its scheme is the brand's (ADR 0006).
		MobileRedirectURL: cfg.MobileRedirectURL(),
		HTTPClient:        httpClient,
		Logger:            logger,
	})
	sessions, err := auth.NewSessions(st, idp, cfg.SessionKey, cfg.SessionKeyPrevious, cfg.TenantID, logger)
	if err != nil {
		return nil, err
	}
	origins := auth.NewOrigins(publicOrigin, cfg.DevOrigins...)
	limiter := ratelimit.NewMemory()
	routes, err := auth.NewRoutes(auth.RoutesConfig{
		IdP: idp, Sessions: sessions, Store: st, Origins: origins,
		TenantID: cfg.TenantID, PublicOrigin: publicOrigin, SessionKey: cfg.SessionKey,
		SessionKeyPrevious: cfg.SessionKeyPrevious, Logger: logger,
		Limiter: limiter, SignupsPerIPHour: cfg.Abuse.SignupsPerIPHour, SignupsPer10Min: cfg.Abuse.SignupsPer10Min,
	})
	if err != nil {
		return nil, err
	}
	ids, err := chat.LeaseIDs(ctx, st, logger)
	if err != nil {
		return nil, err
	}
	deny := outboundDeny(cfg, logger)
	previewAllow := opts.LinkPreviewAllow
	if previewAllow == nil {
		previewAllow = func(ap netip.AddrPort) bool {
			return linkpreview.PublicAddress(ap) && !safehttp.Denied(deny, ap.Addr())
		}
	}
	previews := linkpreview.NewService(st.Pool(), linkpreview.NewFetcher(linkpreview.Options{Allow: previewAllow}), logger)
	objects, err := mediaObjects(cfg, opts.MediaObjects)
	if err != nil {
		return nil, err
	}
	mediaSvc, err := newMedia(cfg, st, limiter, logger, objects)
	if err != nil {
		return nil, err
	}
	chatSvc, err := chat.New(chat.Config{
		TenantID: cfg.TenantID, PublicOrigin: publicOrigin, AppScheme: cfg.AppURLScheme, Operators: cfg.OperatorUserIDs, PhoneKey: cfg.BridgePhoneKey,
		Abuse: chat.AbuseLimits{
			StrangerChatsNew: cfg.Abuse.StrangerChatsNew, StrangerChats: cfg.Abuse.StrangerChats,
			NewAccountAge: time.Duration(cfg.Abuse.NewAccountDays) * 24 * time.Hour, Reporters: cfg.Abuse.Reporters,
		},
	}, chat.Deps{Pool: st.Pool(), IDs: ids, Previews: previews, Media: mediaSvc, Limiter: limiter, Logger: logger})
	if err != nil {
		return nil, err
	}
	if mediaSvc != nil {
		mediaSvc.SetRefresher(chatSvc)
	}
	hub := gateway.NewHub(chatSvc, logger)
	hub.SetMaxOnlineUsers(cfg.MaxOnlineUsers)
	chatSvc.SetRealtime(hub, hub)
	ws, err := gateway.New(gateway.Config{Hub: hub, Sessions: sessions, Toucher: st, Origins: origins, Logger: logger})
	if err != nil {
		return nil, err
	}
	hookSvc, err := hooks.New(hooks.Config{TenantID: cfg.TenantID, PublicOrigin: publicOrigin, AppScheme: cfg.AppURLScheme},
		st.Pool(), chatSvc, limiter, logger)
	if err != nil {
		return nil, err
	}
	miniAppURLs, err := miniapp.NewURLs(publicOrigin)
	if err != nil {
		return nil, err
	}
	miniAppSigner, err := miniapp.NewSigner(cfg.SessionKey, cfg.TenantID)
	if err != nil {
		return nil, err
	}
	botAdmin, err := botadmin.New(st.Pool(), cfg.TenantID, miniAppURLs, limiter, logger)
	if err != nil {
		return nil, err
	}
	botUpdates, err := botupdates.New(st.Pool(), chatSvc, cfg.AppURLScheme, logger.With("component", "botupdates"))
	if err != nil {
		return nil, err
	}
	pushSvc, err := newPush(cfg, st, chatSvc, hub, logger)
	if err != nil {
		return nil, err
	}
	metricsSvc, err := newMetrics(cfg, st, logger)
	if err != nil {
		return nil, err
	}
	if metricsSvc != nil {
		chatSvc.SetMetricReads(metricsSvc)
		metricsSvc.SetAlertNotifier(pushSvc)
	}
	chatSvc.SetCommitObserver(func() {
		botUpdates.Kick()
		pushSvc.Kick()
		metricsSvc.Kick()
	})
	botAPI, err := botapi.New(botapi.Config{TenantID: cfg.TenantID, PublicOrigin: publicOrigin, AppScheme: cfg.AppURLScheme,
		MiniAppKey: miniAppSigner.PublicKey()},
		chatSvc, botAdmin, botUpdates, limiter, logger.With("component", "botapi"))
	if err != nil {
		return nil, err
	}
	if mediaSvc != nil {
		botAPI.UseMedia(mediaSvc)
	}
	botAPI.UseTyper(hub)
	bulk := botbulk.New(st.Pool(), chatSvc, cfg.TenantID, logger.With("component", "botbulk"))
	botAPI.UseBulk(bulk)
	// Webhooks of bots: outbound requests through safehttp; actions in their
	// answers run through the Bot API's own checks.
	if err := botUpdates.EnableWebhooks(botupdates.WebhookOptions{
		TenantID: cfg.TenantID, SessionKey: cfg.SessionKey, SessionKeyPrevious: cfg.SessionKeyPrevious, Local: cfg.BotWebhookLocal, Reply: botAPI.WebhookReply, Deny: deny,
	}); err != nil {
		return nil, err
	}
	assistantSvc, err := newAssistant(ctx, chatSvc, botAdmin, botUpdates, botAPI, logger)
	if err != nil {
		return nil, err
	}
	if assistantSvc != nil {
		assistantSvc.UseBulk(bulk)
	}
	kbSvc, kbTransfers, err := newKB(ctx, cfg, st, objects, logger)
	if err != nil {
		return nil, err
	}
	var intelBot *intelbot.Service
	if kbSvc != nil {
		chatSvc.SetAIChoiceKeeper(kbSvc)
		// The «Tình báo» bot delivers the security and architecture news in a chat; without it (its username
		// taken) the news is kept and nobody is told.
		if intelBot, err = newIntelBot(ctx, chatSvc, botAdmin, botUpdates, botAPI, kbSvc, st, publicOrigin, logger); err != nil {
			return nil, err
		}
		var intelNotifier kb.IntelNotifier
		var archNotifier kb.ArchNotifier
		if intelBot != nil {
			intelNotifier, archNotifier = intelBot, intelBot
			pushSvc.SetNewsBot(intelBot.BotID())
		}
		// The security news lives in the knowledge base (ADR 0040): its texts are sealed with the session key.
		if err := kbSvc.EnableIntel(kb.IntelConfig{SessionKey: cfg.SessionKey, SessionKeyPrevious: cfg.SessionKeyPrevious,
			Notifier: intelNotifier}); err != nil {
			return nil, err
		}
		// The architecture news lives in the knowledge base too (ADR 0042), its texts sealed with the session key.
		if err := kbSvc.EnableArch(kb.ArchConfig{SessionKey: cfg.SessionKey, SessionKeyPrevious: cfg.SessionKeyPrevious,
			Notifier: archNotifier}); err != nil {
			return nil, err
		}
	}
	privacySvc, err := newPrivacy(cfg, st, chatSvc, sessions, botAdmin, mediaSvc, kbSvc, logger)
	if err != nil {
		return nil, err
	}
	keyProofs, err := keyproof.New(subKey(cfg.SessionKey, "key-challenge"))
	if err != nil {
		return nil, err
	}
	grants, err := newGrantRevoker(cfg, st, httpClient, logger)
	if err != nil {
		return nil, err
	}
	var feedback rpc.FeedbackReplier
	var announcer rpc.Announcer
	var takedowns rpc.TakedownNotifier
	if assistantSvc != nil {
		feedback, announcer, takedowns = assistantSvc, assistantSvc, assistantSvc
		chatSvc.SetNotifier(assistantSvc)
		if mediaSvc != nil {
			mediaSvc.SetQuotaNotifier(assistantSvc)
		}
	}
	var bridgeEngine *bridgeengine.Engine
	if cfg.BridgeEnabled {
		box, err := bridge.NewSecretBox(cfg.SessionKey, cfg.SessionKeyPrevious)
		if err != nil {
			return nil, fmt.Errorf("api: bridge secrets: %w", err)
		}
		adapters := bridgeAdapters(cfg, logger.With("component", "bridge"))
		chatSvc.SetComposerOnlyApps(composerOnlyApps(adapters))
		bridgeEngine = bridgeengine.New(bridgeengine.Config{TenantID: cfg.TenantID},
			bridgeengine.Deps{Pool: st.Pool(), Chat: chatSvc, Box: box, Adapters: adapters, Media: mediaSvc, Limiter: limiter, Logger: logger.With("component", "bridge"),
				PhoneKey: cfg.BridgePhoneKey})
	}
	// The Architecture menu's Telegram channels are joined and left on the owner's account
	// through the bridge; without it an approved channel waits to be joined (ADR 0042).
	var archJoiner *archjoin.Joiner
	var archTelegram chatmcp.ArchTelegram
	if bridgeEngine != nil {
		archTelegram = bridgeEngine
		if kbSvc != nil {
			archJoiner = archjoin.New(bridgeEngine, kbSvc, logger.With("component", "arch-join"))
			kbSvc.SetArchJoiner(archJoiner)
		}
	}
	replies, err := replyassist.New(st.Pool(), cfg.TenantID, chatSvc, logger.With("component", "replyassist"))
	if err != nil {
		return nil, err
	}
	var kbMeaning *kbmeaning.Coordinator
	if kbSvc != nil {
		kbMeaning = kbmeaning.New(kbSvc)
	}
	rpcDeps := rpc.Deps{
		Store: st, IdP: idp, Sessions: sessions, Origins: origins, SignIn: routes, Chat: chatSvc, Hooks: hookSvc, Media: mediaSvc,
		Bots: botAdmin, BotUpdates: botUpdates, MiniApp: miniAppSigner, Push: pushSvc, Privacy: privacySvc, Feedback: feedback, Announcer: announcer, TakedownNotifier: takedowns, TenantID: cfg.TenantID,
		TenantName: cfg.TenantDomain, Logger: logger, KeyProofs: keyProofs, MachineGrants: grants, Bridge: bridgeEngine, Replies: replies,
		KB: kbSvc, KBMeaning: kbMeaning, KBTransfers: kbTransfers, KBOfficeOrigin: cfg.KBOfficeOrigin, KBShareOrigin: cfg.KBShareOrigin,
		Metrics: metricsSvc,
	}
	rpcHandler, err := rpc.NewHandler(rpcDeps)
	if err != nil {
		return nil, err
	}
	// The AI analyses of metric boards: written by the owner's machine, kept as Knowledge documents and told
	// in the Assistant's chat (ADR 0036).
	var metricsAnalyzer machineapi.MetricsAnalyzer
	if metricsSvc != nil {
		var docs metrics.AnalysisDocs
		if kbSvc != nil {
			docs = kbSvc
		}
		var chatOut metrics.AnalysisChat
		if assistantSvc != nil {
			chatOut = assistantSvc
		}
		metricsSvc.SetAnalysisOutputs(docs, chatOut, logger.With("component", "metrics-analysis"))
		metricsAnalyzer = metricsSvc
	}
	// Search by meaning runs on the owner's tunelo machine (ADR 0035); the web asks it beside the keyword search.
	var kbSearches machineapi.KBSearches
	if kbMeaning != nil {
		kbSearches = kbMeaning
	}
	// The «Tình báo» bot's AI checks run on the owner's reader machine, which takes them as it asks (ADR 0044).
	var intelTriage machineapi.IntelTriager
	if intelBot != nil {
		intelTriage = intelBot
	}
	machines, err := machineapi.New(machineapi.Config{
		TenantID: cfg.TenantID, TenantDomain: cfg.TenantDomain, Resource: publicOrigin + "/mcp", AdmitNewUser: routes.AdmitSignup,
		KeyProofs: keyProofs, Grants: grants, Alerts: hookSvc, Reports: hookSvc, Inbox: chatSvc, Replies: replies,
		Metrics: metricsAnalyzer, KBSearches: kbSearches, IntelTriage: intelTriage,
	},
		st, idp, pushSvc, limiter, logger.With("component", "machineapi"))
	if err != nil {
		return nil, err
	}
	// Security notices of the IdP go out through the assistant; without it
	// they are accepted and dropped (ADR 0015).
	var accountNotifier accountnotice.Notifier
	if assistantSvc != nil {
		accountNotifier = assistantSvc
	}
	accountNotices, err := accountnotice.New(accountnotice.Config{TenantID: cfg.TenantID, Audience: publicOrigin + accountnotice.Path},
		st, idp, accountNotifier, limiter, logger.With("component", "accountnotice"))
	if err != nil {
		return nil, err
	}
	// Accounts are deleted only at the IdP, which pushes the event here
	// (ADR 0016).
	accountDeleted, err := accountdeleted.New(accountdeleted.Config{Audience: publicOrigin + accountdeleted.Path},
		idp, privacySvc, logger.With("component", "accountdeleted"))
	if err != nil {
		return nil, err
	}
	mcpHandler, err := newMCP(cfg, st, idp, origins, limiter, rpc.NewInProcess(rpcDeps), kbSvc, archTelegram, metricsSvc, replies, logger)
	if err != nil {
		return nil, err
	}
	if err := chatSvc.Start(ctx); err != nil {
		return nil, err
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", healthz(st))
	routes.Register(mux)
	// The native app calls /rpc cross-origin from its WebView (ADR 0011).
	mux.Handle("/rpc/", auth.NativeCORS(origins, http.StripPrefix("/rpc", rpcHandler)))
	mux.Handle("GET /ws", ws)
	for _, route := range hooks.Routes {
		mux.Handle(route, hookSvc)
	}
	// Metric boards no longer take webhooks (ADR 0044): the URLs they gave
	// out answer 410 Gone, so a sender learns to stop, instead of falling
	// through to the chat's hooks.
	mux.HandleFunc(removedMetricWebhookRoute, removedMetricWebhook)
	mux.Handle(botapi.Prefix, botAPI)
	// tunelo sends no Origin and has no user session: its calls are
	// not under /rpc (ADR 0013).
	mux.Handle(machineapi.Prefix, machines.Handler())
	// The IdP's server calls it with its own token, no session or Origin.
	accountNotices.Register(mux)
	accountDeleted.Register(mux)
	mcpHandler.Register(mux)

	loopCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	app := &App{Handler: mux, IdP: idp, Sessions: sessions, Chat: chatSvc, Hooks: hookSvc, Media: mediaSvc, Hub: hub,
		BotAdmin: botAdmin, BotUpdates: botUpdates, Assistant: assistantSvc, Push: pushSvc, Privacy: privacySvc, Machines: machines, logger: logger,
		cancel: cancel}
	loops := []func(context.Context){
		ids.Run, chatSvc.RunOutboxSweeper, chatSvc.RunMaintenance, hub.RunActivity, ws.RunSweeps, hookSvc.Run, botUpdates.Run,
		pushSvc.Run, privacySvc.Run, grants.Run, replies.CleanContexts,
		func(ctx context.Context) { runEvery(ctx, time.Minute, func() { limiter.Sweep(10 * time.Minute) }) },
		func(ctx context.Context) {
			runEvery(ctx, botAbuseRuleEvery, func() {
				if err := chatSvc.ApplyBotAbuseRule(ctx); err != nil && ctx.Err() == nil {
					logger.Warn("bot anti-abuse rule failed", "err", err)
				}
			})
		},
	}
	opsGroup := watch.NewGroup(watch.GroupConfig{
		TenantID: cfg.TenantID, Operators: cfg.OperatorUserIDs, Pool: st.Pool(), Chats: chatSvc, Hooks: hookSvc,
		Logger: logger.With("component", "watch"),
	})
	chatSvc.SetOpsSignals(watch.NewSignals(opsGroup, publicOrigin))
	digest := watch.NewDigest(watch.DigestConfig{TenantID: cfg.TenantID, Pool: st.Pool(), Group: opsGroup, Logger: logger.With("component", "watch")})
	loops = append(loops, bulk.Run, newWatcher(cfg, st, chatSvc, hookSvc, opsGroup, logger).Run, digest.Run)
	if assistantSvc != nil {
		// Overdue open items and reply cap warnings go out through the
		// assistant's chat; without the assistant there is nowhere to write.
		reminders, err := replyassist.NewReminders(replies, replyassist.ReminderDeps{
			Chats: chatSvc, Bot: botAPI, Push: pushSvc, Origin: publicOrigin,
		})
		if err != nil {
			cancel()
			return nil, err
		}
		loops = append(loops, assistantSvc.Run, reminders.Run)
	}
	var hosts []hostRoute
	if mediaSvc != nil {
		hosts = append(hosts, hostRoute{cfg.Media.PublicURL.Host, withKBTransfers(kbTransfers, withExportDownloads(privacySvc, mediaSvc.Handler()))})
		loops = append(loops, mediaSvc.RunLifecycle, mediaSvc.RunWorker)
	}
	if kbSvc != nil && cfg.KBShareOrigin != "" {
		// The share site: its own routes only, never the chat's session.
		shareCfg := share.Config{Origin: cfg.KBShareOrigin, KB: kbSvc, Limiter: limiter, ViewerOrigin: cfg.KBViewerOrigin,
			TicketKey: share.TicketKey(cfg.SessionKey), Logger: logger.With("component", "kb-share")}
		shareSite, err := share.New(shareCfg)
		if err != nil {
			cancel()
			return nil, err
		}
		hosts = append(hosts, hostRoute{strings.TrimPrefix(cfg.KBShareOrigin, "https://"), shareSite})
		if cfg.KBViewerOrigin != "" {
			// The Office viewer's own host: its frame, files and code only.
			viewer, err := share.NewViewer(shareCfg)
			if err != nil {
				cancel()
				return nil, err
			}
			hosts = append(hosts, hostRoute{strings.TrimPrefix(cfg.KBViewerOrigin, "https://"), viewer})
		}
	}
	var appHandler http.Handler = mux
	if cfg.Env == config.EnvProduction && cfg.PublicURL != nil {
		appHandler = onlyHost(mux, cfg.PublicURL.Host)
	}
	app.Handler = byHost(appHandler, hosts...)
	if bridgeEngine != nil {
		// The bridge stops as soon as shutdown begins, not after the drain: its sidecars get
		// the same signal and exit at once, and a run that outlived them would reconnect them.
		loops = append(loops, func(loopCtx context.Context) {
			bridgeCtx, cancel := context.WithCancel(loopCtx)
			defer cancel()
			defer context.AfterFunc(ctx, cancel)()
			bridgeEngine.Run(bridgeCtx)
		})
	}
	if archJoiner != nil {
		// Stops with the bridge it calls.
		loops = append(loops, func(loopCtx context.Context) {
			joinCtx, cancel := context.WithCancel(loopCtx)
			defer cancel()
			defer context.AfterFunc(ctx, cancel)()
			archJoiner.Run(joinCtx)
		})
	}
	if metricsSvc != nil {
		loops = append(loops, func(ctx context.Context) { metricsSvc.RunSources(ctx, chatSvc, logger.With("component", "metrics")) })
	}
	if intelBot != nil {
		loops = append(loops, intelBot.Run, intelBot.RunDigests, intelBot.RunTriageSweeper)
	}
	if kbSvc != nil {
		kbLogger := logger.With("component", "kb")
		loops = append(loops, func(ctx context.Context) { kbSvc.RunHousekeeping(ctx, kbLogger) },
			func(ctx context.Context) { kbSvc.RunExtraction(ctx, kbLogger) })
	}
	for _, loop := range loops {
		app.loops.Add(1)
		go func() {
			defer app.loops.Done()
			loop(loopCtx)
		}()
	}
	return app, nil
}

// Production layout of the shared server (infra/chat): the watchdog checks
// these when they exist.
const (
	backupDir = "/opt/chat/backups"
	// nginx, which serves the certificate.
	originTLS = "127.0.0.1:443"
)

// newWatcher sets up the watchdog: problems of the service (outbox, log
// errors, certificate) and of the machine (memory, disk, backups).
func newWatcher(cfg config.Config, st *store.Store, chatSvc *chat.Service, hookSvc *hooks.Service, group *watch.Group, logger *slog.Logger) *watch.Watcher {
	checks := []watch.Check{watch.Outbox(st.Pool(), cfg.TenantID, []string{botupdates.CursorName, push.CursorName}, time.Now), watch.Errors(watch.Process)}
	if cfg.PublicURL != nil && cfg.PublicURL.Scheme == "https" {
		checks = append(checks, watch.Cert(cfg.PublicURL.Hostname(), originTLS, time.Now))
	}
	disks := []string{"/"}
	if cfg.Media != nil && cfg.Media.Root != "" {
		disks = append(disks, cfg.Media.Root)
	}
	checks = append(checks, watch.Memory(), watch.Disk(disks...), watch.Backup(backupDir, time.Now))
	return watch.New(watch.Config{
		TenantID: cfg.TenantID, Operators: cfg.OperatorUserIDs, Pool: st.Pool(),
		Chats: chatSvc, Hooks: hookSvc, Checks: checks, Logger: logger.With("component", "watch"), Group: group,
	})
}

// newMCP sets up the MCP endpoint (/mcp, ADR 0012): its resource is
// CHAT_PUBLIC_URL + /mcp, the audience of the IdP access tokens it takes.
// kbSvc (nil while KB_ENABLED is off) adds the knowledge base tools.
func newMCP(cfg config.Config, st *store.Store, idp *auth.IdP, origins *auth.Origins, limiter ratelimit.Limiter,
	services *rpc.InProcess, kbSvc *kb.Service, archTelegram chatmcp.ArchTelegram, metricsSvc *metrics.Service, replies *replyassist.Service, logger *slog.Logger,
) (*chatmcp.Handler, error) {
	names, err := brand.Load()
	if err != nil {
		return nil, err
	}
	return chatmcp.New(chatmcp.Config{
		Resource: cfg.PublicOrigin() + "/mcp", Issuer: cfg.OIDCIssuer, ResourceName: names.AppName + " MCP",
		TenantID: cfg.TenantID, IdP: idp, Store: st, Services: services, Limiter: limiter,
		AllowOrigin: origins.Allowed, SessionKey: cfg.SessionKey, Operators: cfg.OperatorUserIDs,
		VictoriaMetricsURL: cfg.VictoriaMetricsURL, VictoriaLogsURL: cfg.VictoriaLogsURL, KB: kbSvc, ArchTelegram: archTelegram, Metrics: metricsSvc, Profiles: replies,
		Logger: logger.With("component", "mcp"),
	})
}

// subKey derives a key for one use from the session key, so a value made
// for that use never verifies as another.
func subKey(sessionKey []byte, use string) []byte {
	m := hmac.New(sha256.New, sessionKey)
	m.Write([]byte("chat-subkey:" + use))
	return m.Sum(nil)
}

// newGrantRevoker sets up the revocation of removed machines' IdP grants:
// off (grants stay pending) without TUNELO_GRANT_REVOKE_URL.
func newGrantRevoker(cfg config.Config, st *store.Store, httpClient *http.Client, logger *slog.Logger) (*agentgrant.Revoker, error) {
	logger = logger.With("component", "agentgrant")
	var client agentgrant.Client
	if cfg.TuneloGrantRevokeURL != "" {
		c, err := agentgrant.NewHTTPClient(cfg.TuneloGrantRevokeURL, cfg.OIDCClientID, cfg.OIDCClientSecret, httpClient)
		if err != nil {
			return nil, err
		}
		client = c
	}
	logger.Info("tunelo grant revocation", "enabled", client != nil)
	return agentgrant.New(st, client, cfg.TenantID, logger), nil
}

// newPush sets up Web Push: off (registrations refused, no consumer)
// without WEB_PUSH_VAPID_PRIVATE_KEY.
func newPush(cfg config.Config, st *store.Store, chatSvc *chat.Service, hub *gateway.Hub, logger *slog.Logger) (*push.Service, error) {
	names, err := brand.Load()
	if err != nil {
		return nil, err
	}
	var sender *webpush.Sender
	if wp := cfg.WebPush; wp != nil {
		vapid, err := webpush.NewVAPID(wp.VAPIDKey, wp.Subject)
		if err != nil {
			return nil, err
		}
		if sender, err = webpush.NewSender(vapid, webpush.SenderOptions{AllowLocal: wp.AllowLocal, PadTo: push.PadTo}); err != nil {
			return nil, err
		}
	}
	logger.Info("web push", "enabled", sender != nil)
	return push.New(st.Pool(), chatSvc, hub, push.Config{
		TenantID: cfg.TenantID, AppName: names.PushSenderName, Sender: sender,
		SessionIdleTimeout: store.SessionIdleTimeout, SessionMaxAge: store.SessionMaxAge,
	}, logger.With("component", "push"))
}

// newMetrics sets up the metric boards when METRICS_ENABLED is set (nil
// otherwise), open to the accounts of METRICS_OWNER_IDS only.
func newMetrics(cfg config.Config, st *store.Store, logger *slog.Logger) (*metrics.Service, error) {
	if !cfg.MetricsEnabled {
		return nil, nil
	}
	svc, err := metrics.New(st.Pool(), metrics.Config{Owners: cfg.MetricsOwnerIDs})
	if err != nil {
		return nil, err
	}
	if len(cfg.MetricsOwnerIDs) == 0 {
		logger.Warn("metric boards are on but METRICS_OWNER_IDS is empty: nobody can use them")
	} else {
		logger.Info("metric boards", "owners", len(cfg.MetricsOwnerIDs))
	}
	return svc, nil
}

// newKB sets up the knowledge base when KB_ENABLED is set (nil otherwise):
// the switch file and the privacy log, which every account deletion of it
// writes to. A privacy log that does not hold what the database depends on
// keeps the knowledge base closed without stopping the chat. With media
// storage it keeps its files there (keys under kb/) and serves them from
// the media host (transfers; nil without media).
func newKB(ctx context.Context, cfg config.Config, st *store.Store, objects media.Objects, logger *slog.Logger) (*kb.Service, *rpc.KBTransfers, error) {
	if !cfg.KBEnabled {
		return nil, nil, nil
	}
	svc, err := kb.New(st.Pool(), cfg.TenantID, cfg.KBStateFile)
	if err != nil {
		return nil, nil, err
	}
	var transfers *rpc.KBTransfers
	if m := cfg.Media; m != nil && objects != nil {
		if err := svc.EnableFiles(kb.FilesConfig{Objects: objects, MinFreeBytes: m.MinFreeBytes}); err != nil {
			return nil, nil, err
		}
		if cfg.KBTikaURL != "" {
			if err := svc.EnableExtraction(kb.ExtractConfig{TikaURL: cfg.KBTikaURL}); err != nil {
				return nil, nil, err
			}
		}
		transfers, err = rpc.NewKBTransfers(svc, cfg.TenantID, m.PublicOrigin(), cfg.SessionKey, cfg.SessionKeyPrevious, logger.With("component", "kb"))
		if err != nil {
			return nil, nil, err
		}
	}
	logger.Info("knowledge base", "files", transfers != nil, "text_extraction", transfers != nil && cfg.KBTikaURL != "")
	err = svc.EnablePrivacyLog(ctx, kb.LogConfig{Dir: cfg.KBPrivacyLogDir, Recipient: cfg.KBPrivacyLogRecipient, KeepDays: cfg.KBPrivacyLogKeepDays})
	if errors.Is(err, kb.ErrClosed) {
		logger.Error("knowledge base closed: its privacy log does not match the database", "err", err)
		return svc, transfers, nil
	}
	if err != nil {
		return nil, nil, err
	}
	return svc, transfers, nil
}

// withKBTransfers serves the knowledge base file downloads and uploads
// (rpc.KBDownloadPrefix, rpc.KBUploadPrefix) on the media host in front of
// next; nil t (the knowledge base off) leaves next alone. Preflights go on
// to the media handler, which allows the same methods and headers.
func withKBTransfers(t *rpc.KBTransfers, next http.Handler) http.Handler {
	if t == nil {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		kbPath := strings.HasPrefix(r.URL.Path, rpc.KBDownloadPrefix) || strings.HasPrefix(r.URL.Path, rpc.KBUploadPrefix)
		if kbPath && r.Method != http.MethodOptions {
			t.ServeHTTP(w, r)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// newPrivacy sets up data exports and account deletion. Exports need the
// media host (downloads) and an export directory (by default under the
// filesystem media root); without them only deletion works.
func newPrivacy(cfg config.Config, st *store.Store, chatSvc *chat.Service, sessions *auth.Sessions, bots *botadmin.Service,
	mediaSvc *media.Service, kbSvc *kb.Service, logger *slog.Logger) (*privacy.Service, error) {
	pc := privacy.Config{TenantID: cfg.TenantID, SessionKey: cfg.SessionKey, SessionKeyPrevious: cfg.SessionKeyPrevious}
	deps := privacy.Deps{Pool: st.Pool(), Chat: chatSvc, Sessions: sessions, Bots: bots, Logger: logger.With("component", "privacy")}
	if kbSvc != nil {
		deps.KB = kbSvc
	}
	if m := cfg.Media; m != nil && mediaSvc != nil {
		pc.ExportDir, pc.MediaOrigin, pc.MinFreeBytes = m.ExportDir, m.PublicOrigin(), m.MinFreeBytes
		deps.Media = mediaSvc
	}
	svc, err := privacy.New(pc, deps)
	if err != nil {
		return nil, err
	}
	logger.Info("data exports", "enabled", svc.ExportsEnabled())
	return svc, nil
}

// withExportDownloads serves the data export downloads (privacy.
// DownloadPrefix) on the media host in front of the media handler.
func withExportDownloads(p *privacy.Service, media http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, privacy.DownloadPrefix) {
			p.ServeDownload(w, r)
			return
		}
		media.ServeHTTP(w, r)
	})
}

// newAssistant sets up the tenant's assistant bot. When another account
// holds its username the app runs without it (logged as an error for the
// operators); any other failure stops the start like other database errors.
func newAssistant(ctx context.Context, chatSvc *chat.Service, admin *botadmin.Service, updates *botupdates.Service,
	botAPI *botapi.Service, logger *slog.Logger) (*assistant.Service, error) {
	names, err := brand.Load()
	if err != nil {
		return nil, err
	}
	svc, err := assistant.New(chatSvc, admin, updates, botAPI, names, logger.With("component", "assistant"))
	if err != nil {
		return nil, err
	}
	err = svc.Ensure(ctx)
	if errors.Is(err, botadmin.ErrSystemUsernameTaken) {
		logger.Error("assistant bot is off: another account holds its username; rename that account and restart",
			"username", assistant.Username)
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("api: assistant bot: %w", err)
	}
	logger.Info("assistant bot ready", "bot_id", svc.BotID(), "username", assistant.Username)
	return svc, nil
}

// newIntelBot sets up the «Tình báo» bot of the knowledge base's news. When another account holds its
// username the app runs without it (logged as an error for the operators); any other failure stops the start.
func newIntelBot(ctx context.Context, chatSvc *chat.Service, admin *botadmin.Service, updates *botupdates.Service,
	botAPI *botapi.Service, kbSvc *kb.Service, st *store.Store, origin string, logger *slog.Logger) (*intelbot.Service, error) {
	names, err := brand.Load()
	if err != nil {
		return nil, err
	}
	svc, err := intelbot.New(intelbot.Config{Chat: chatSvc, Admin: admin, Updates: updates, API: botAPI, KB: kbSvc, Pool: st.Pool(),
		Names: names, Origin: origin, Logger: logger.With("component", "intelbot")})
	if err != nil {
		return nil, err
	}
	err = svc.Ensure(ctx)
	if errors.Is(err, botadmin.ErrSystemUsernameTaken) {
		logger.Error("intel bot is off: another account holds its username; rename that account and restart",
			"username", intelbot.Username)
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("api: intel bot: %w", err)
	}
	logger.Info("intel bot ready", "bot_id", svc.BotID(), "username", intelbot.Username)
	return svc, nil
}

// outboundDeny is what URLs chosen by users and bots (webhooks, link
// previews) may not reach: OUTBOUND_DENY_CIDRS and the public addresses of
// this host's interfaces. A failure to list the interfaces is logged, not
// fatal: the configured list still applies.
func outboundDeny(cfg config.Config, logger *slog.Logger) []netip.Prefix {
	deny := append([]netip.Prefix(nil), cfg.OutboundDeny...)
	host, err := safehttp.HostAddresses()
	if err != nil {
		logger.Warn("listing this host's addresses failed; only OUTBOUND_DENY_CIDRS is refused", "err", err)
	}
	for _, p := range host {
		// OUTBOUND_DENY_CIDRS often names this host already.
		if !slices.Contains(deny, p) {
			deny = append(deny, p)
		}
	}
	ranges := make([]string, len(deny))
	for i, p := range deny {
		ranges[i] = p.String()
	}
	logger.Info("outbound requests refuse these ranges", "configured", len(cfg.OutboundDeny), "ranges", ranges)
	return deny
}

// mediaObjects opens the configured storage (nil without media); objects
// set by a test stands in for it. The chat's media and the knowledge base
// share it.
func mediaObjects(cfg config.Config, objects media.Objects) (media.Objects, error) {
	m := cfg.Media
	if m == nil || objects != nil {
		return objects, nil
	}
	switch m.Storage {
	case config.StorageS3:
		return media.NewS3(media.S3Config{
			Endpoint: m.Endpoint, PublicEndpoint: m.PublicEndpoint, Region: m.Region, Bucket: m.Bucket,
			AccessKey: m.AccessKey, SecretKey: m.SecretKey, PathStyle: m.PathStyle, Prefix: m.Prefix,
		})
	default:
		return media.NewFilesystem(m.Root)
	}
}

// newMedia builds the media service on objects when storage is configured.
func newMedia(cfg config.Config, st *store.Store, limiter ratelimit.Limiter, logger *slog.Logger, objects media.Objects) (*media.Service, error) {
	m := cfg.Media
	if m == nil {
		return nil, nil
	}
	return media.New(media.Config{
		TenantID: cfg.TenantID, PublicOrigin: m.PublicOrigin(), UploadMaxBytes: m.UploadMaxBytes,
		UserQuotaBytes: m.UserQuotaBytes, UploadMode: m.UploadMode, FFmpegPath: m.FFmpegPath, SessionKey: cfg.SessionKey,
		SessionKeyPrevious: cfg.SessionKeyPrevious, MinFreeBytes: m.MinFreeBytes,
	}, st.Pool(), objects, limiter, logger.With("component", "media"))
}

// hostRoute serves one host other than the app's with its own handler.
type hostRoute struct {
	host    string
	handler http.Handler
}

// byHost sends requests for the media host and the share site to their
// handlers and everything else to the app: no app route (cookies, RPC)
// answers on those hosts, and none of their routes on the app's hosts. The
// host is compared whole (port included), never taken from a forwarded
// header.
func byHost(app http.Handler, routes ...hostRoute) http.Handler {
	if len(routes) == 0 {
		return app
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := normalHost(r.Host)
		for _, route := range routes {
			if strings.EqualFold(host, normalHost(route.host)) {
				route.handler.ServeHTTP(w, r)
				return
			}
		}
		app.ServeHTTP(w, r)
	})
}

// onlyHost answers 421 Misdirected Request to a request whose Host is not
// the app's own (the media and share hosts never get here: byHost sent them
// to their handlers). Nginx already closes a connection for a host it does
// not serve; this is the second wall for a request that reaches the app
// another way (a wrong proxy rule, a direct call), so no app route (cookies,
// RPC, OIDC) answers for a host the app was not set up for. /healthz is
// answered for any host: it holds what the public one holds, and deploy
// scripts and probes call it on the loopback address.
func onlyHost(app http.Handler, host string) http.Handler {
	own := normalHost(host)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.EqualFold(normalHost(r.Host), own) ||
			((r.Method == http.MethodGet || r.Method == http.MethodHead) && r.URL.Path == "/healthz") {
			app.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		http.Error(w, "misdirected request", http.StatusMisdirectedRequest)
	})
}

// normalHost drops what names the same https host differently: the
// default port and a trailing dot.
func normalHost(host string) string {
	host = strings.TrimSuffix(host, ":443")
	return strings.TrimSuffix(host, ".")
}

// botAbuseRuleEvery is how often the bot anti-abuse rule runs.
const botAbuseRuleEvery = 10 * time.Minute

func runEvery(ctx context.Context, every time.Duration, fn func()) {
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			fn()
		}
	}
}

// Shutdown closes the realtime sockets (asking clients to reconnect), stops
// the background loops, drains queued deliveries and background IdP work.
// Call it after the HTTP server stopped accepting requests and before the
// store is closed.
func (a *App) Shutdown() {
	a.shutdown.Do(func() {
		ctx, cancel := context.WithTimeout(context.Background(), socketsTimeout)
		a.Hub.Shutdown(ctx)
		cancel()
		a.cancel()
		a.Machines.Close()
		a.loops.Wait()
		a.Chat.Stop()
		// After the dispatcher drained: its realtime counts are in memory.
		flushCtx, cancelFlush := context.WithTimeout(context.Background(), socketsTimeout)
		if err := a.Hooks.Flush(flushCtx); err != nil {
			a.logger.Warn("hook counters lost at shutdown", "err", err)
		}
		cancelFlush()
		a.Sessions.Wait()
	})
}

// healthz answers {"status":"ok","db":"connected"}, or 503 when the
// database does not answer.
// removedMetricWebhookRoute is the pattern of the webhook URLs metric
// boards used to give out.
const removedMetricWebhookRoute = "POST /hook/m/{id}/{token}"

// removedMetricWebhook answers 410 Gone without reading the body.
func removedMetricWebhook(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusGone)
	// A constant body; a failed write only means the caller left.
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "hook_gone", "description": "metric boards no longer take webhooks"})
}

func healthz(st *store.Store) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), healthTimeout)
		defer cancel()
		status, body := http.StatusOK, map[string]string{"status": "ok", "db": "connected"}
		if err := st.Ping(ctx); err != nil {
			status, body = http.StatusServiceUnavailable, map[string]string{"status": "error", "db": "unreachable"}
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(body)
	}
}

// Run serves the api role until SIGINT or SIGTERM, then drains requests and
// background IdP work.
func Run(ctx context.Context, cfg config.Config, logger *slog.Logger) error {
	return RunWrapped(ctx, cfg, logger, nil)
}

// RunWrapped is Run with the app's handler passed through wrap (nil leaves
// it as is); wrap also gets the app. The local end-to-end stack uses it to
// cut realtime sockets and switch the assistant on demand; production runs
// plain Run.
func RunWrapped(ctx context.Context, cfg config.Config, logger *slog.Logger, wrap func(*App, http.Handler) http.Handler) error {
	ctx, stop := signal.NotifyContext(ctx, syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	st, err := store.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer st.Close()
	if err := st.EnsureTenant(ctx, cfg.TenantID, cfg.TenantDomain, cfg.TenantDomain); err != nil {
		return err
	}
	app, err := New(ctx, cfg, st, nil, logger, Options{})
	if err != nil {
		return err
	}
	go app.IdP.RunDiscovery(ctx)

	handler := app.Handler
	if wrap != nil {
		handler = wrap(app, handler)
	}
	srv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
		ErrorLog:          slog.NewLogLogger(logger.Handler(), slog.LevelWarn),
	}
	// Long polls of the Bot API end at once on shutdown instead of holding
	// the drain for up to 50 seconds.
	srv.RegisterOnShutdown(app.BotUpdates.ReleasePolls)
	serveErr := make(chan error, 1)
	go func() { serveErr <- srv.ListenAndServe() }()
	logger.Info("api listening", "addr", cfg.ListenAddr, "public_origin", cfg.PublicOrigin(), "env", cfg.Env,
		"operators", len(cfg.OperatorUserIDs))

	select {
	case err := <-serveErr:
		return fmt.Errorf("api: serve: %w", err)
	case <-ctx.Done():
	}
	logger.Info("api shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()
	err = srv.Shutdown(shutdownCtx)
	app.Shutdown()
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		return fmt.Errorf("api: shutdown: %w", err)
	}
	return nil
}
