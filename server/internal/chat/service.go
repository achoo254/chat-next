// Package chat is the messaging core: chats and members, messages, forum
// topics, invite links, privacy and blocks, and the sync logs of ADR 0002
// (per-user pts, per-chat chat_pts for sync_mode=large, server_epoch) with
// the outbox of ADR 0003.
//
// Every mutation runs in one transaction that also appends its updates to
// the logs and writes its outbox row; after commit the updates are rendered
// for each recipient and handed to the realtime Sink. Lock order inside a
// transaction is always: the chat row, then chat_members rows (sorted by
// user id), then user_state rows (sorted by user id, one statement), so
// chats with shared members never deadlock.
package chat

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/linkpreview"
	"app.local/server/internal/media"
	"app.local/server/internal/miniapp"
	"app.local/server/internal/phone"
	"app.local/server/internal/ratelimit"
	"app.local/server/internal/search"
	"connectrpc.com/connect"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Config holds the limits of the messaging core. Zero values take the
// defaults of DefaultConfig.
type Config struct {
	TenantID string
	// PhoneKey keys the hash of a phone number (BRIDGE_PHONE_KEY); empty turns finding people by
	// phone number off.
	PhoneKey []byte
	// PublicOrigin is the web origin invite links point at.
	PublicOrigin string
	// AppScheme is the app's own URL scheme allowed in links (ADR 0004).
	AppScheme string
	// LargeChatThreshold: a chat switches to sync_mode=large when its member
	// count goes above it (ADR 0002).
	LargeChatThreshold int
	// MessageLengthMax counts code points (AppConfig.message_length_max).
	MessageLengthMax int
	// CaptionLengthMax bounds media captions (AppConfig.caption_length_max).
	CaptionLengthMax int
	// AlbumSizeMax bounds the items of an album (AppConfig.album_size_max).
	AlbumSizeMax  int
	EditTimeLimit time.Duration
	// Read receipts per member: groups up to this size, messages this young.
	ReadReceiptsMemberMax int
	ReadReceiptsMaxAge    time.Duration
	// LogRetentionDays is how long update logs and the outbox are kept.
	LogRetentionDays int
	// ChatMembersMax caps the members of one group or channel.
	ChatMembersMax int
	// Operators are the user ids allowed to use the moderation queue; none
	// by default.
	Operators []int64
	// Abuse limits cold outreach; the zero value turns it off.
	Abuse AbuseLimits
}

// DefaultConfig returns the stage 1 limits; they match rpc.newAppConfig.
func DefaultConfig() Config {
	return Config{
		LargeChatThreshold:    200,
		MessageLengthMax:      4096,
		CaptionLengthMax:      1024,
		AlbumSizeMax:          10,
		EditTimeLimit:         48 * time.Hour,
		ReadReceiptsMemberMax: 100,
		ReadReceiptsMaxAge:    7 * 24 * time.Hour,
		LogRetentionDays:      30,
		ChatMembersMax:        200000,
	}
}

// IDSource issues Snowflake message keys.
type IDSource interface {
	Next() (int64, error)
}

// Presence reports which users have a foreground realtime session.
type Presence interface {
	Online(userID int64) bool
	// OnlineUsers lists every user online now.
	OnlineUsers() []int64
}

// Sink receives rendered realtime frames (the gateway hub).
type Sink interface {
	// SendUser delivers a frame to every socket of the user.
	SendUser(userID int64, frame *appv1.ServerFrame)
	// ChatViewers lists users with a socket that has the large chat open or
	// visible.
	ChatViewers(chatID int64) []int64
	// SendChatViewers delivers a frame to the user's sockets that have the
	// chat open or visible.
	SendChatViewer(userID, chatID int64, frame *appv1.ServerFrame)
	// ChatActivity reports news in a large chat's log; the sink sends a
	// coalesced chat_activity hint to members not viewing it.
	ChatActivity(chatID, chatPts, topSeq int64)
	// RevokeSession closes the session's sockets with SessionRevokedFrame.
	RevokeSession(sessionID int64, reason appv1.SessionRevokeReason)
	// ForgetChat drops the chat from the user's sockets (open chat, visible
	// set) after the user left it.
	ForgetChat(userID, chatID int64)
	// ResyncAll asks every socket to reconnect and catch up.
	ResyncAll(reason appv1.ResyncReason)
}

// Service implements the messaging core for one tenant.
type Service struct {
	pool     *pgxpool.Pool
	phones   *phone.Hasher
	cfg      Config
	ids      IDSource
	previews *linkpreview.Service
	// media is nil when no storage is configured.
	media    *media.Service
	searcher search.Searcher
	limiter  ratelimit.Limiter
	logger   *slog.Logger
	// operators is Config.Operators as a set.
	operators map[int64]bool
	// miniAppURLs checks the Mini App URLs of bot buttons.
	miniAppURLs *miniapp.URLs

	mu       sync.RWMutex
	sink     Sink
	presence Presence
	// notifier tells users about moderation decisions (SetNotifier).
	notifier Notifier
	// signals tells the operators about new feedback and reports
	// (SetOpsSignals).
	signals OpsSignals
	// committed, when set, learns that a transaction wrote outbox rows
	// (the bot update consumer cuts them right away).
	committed func()
	// composerOnly names the apps whose linked chats take only composer text
	// (SetComposerOnlyApps).
	composerOnly map[string]bool
	// aiChoices keeps the knowledge base's copy of hidden-from-AI choices
	// (SetAIChoiceKeeper); nil while the knowledge base is off.
	aiChoices AIChoiceKeeper
	// importedReaders tells who read a message of a chat synced with another
	// app (SetImportedReaders); nil while the Chat Bridge is off.
	importedReaders ImportedReaders
	epoch           int64
	// previewSlots bounds the link preview fetches running after sends.
	previewSlots chan struct{}

	// onlineCounts caches GetChatOnlineCount per chat and viewer.
	onlineMu     sync.Mutex
	onlineCounts map[onlineKey]onlineEntry

	dispatch *dispatcher
	// systemBot is the tenant's assistant bot (0 until SetSystemBot).
	systemBot atomic.Int64
	// background tracks goroutines Stop must wait for; stopCtx ends them.
	background sync.WaitGroup
	stopCtx    context.Context
	stopAll    context.CancelFunc
}

// Deps are the collaborators of the Service.
type Deps struct {
	Pool     *pgxpool.Pool
	IDs      IDSource
	Previews *linkpreview.Service
	// Media is optional: without it media sends answer media_disabled and
	// link previews have no photos.
	Media *media.Service
	// Searcher finds messages for SearchService; nil means the Postgres
	// searcher on Pool.
	Searcher search.Searcher
	Limiter  ratelimit.Limiter
	Logger   *slog.Logger
}

// New returns the Service; call Start before serving.
func New(cfg Config, d Deps) (*Service, error) {
	def := DefaultConfig()
	if cfg.TenantID == "" {
		return nil, errors.New("chat: TenantID is required")
	}
	if cfg.LargeChatThreshold <= 0 {
		cfg.LargeChatThreshold = def.LargeChatThreshold
	}
	if cfg.MessageLengthMax <= 0 {
		cfg.MessageLengthMax = def.MessageLengthMax
	}
	if cfg.CaptionLengthMax <= 0 {
		cfg.CaptionLengthMax = def.CaptionLengthMax
	}
	if cfg.AlbumSizeMax <= 0 {
		cfg.AlbumSizeMax = def.AlbumSizeMax
	}
	if cfg.EditTimeLimit <= 0 {
		cfg.EditTimeLimit = def.EditTimeLimit
	}
	if cfg.ReadReceiptsMemberMax <= 0 {
		cfg.ReadReceiptsMemberMax = def.ReadReceiptsMemberMax
	}
	if cfg.ReadReceiptsMaxAge <= 0 {
		cfg.ReadReceiptsMaxAge = def.ReadReceiptsMaxAge
	}
	if cfg.LogRetentionDays <= 0 {
		cfg.LogRetentionDays = def.LogRetentionDays
	}
	if cfg.ChatMembersMax <= 0 {
		cfg.ChatMembersMax = def.ChatMembersMax
	}
	if d.Pool == nil || d.IDs == nil || d.Previews == nil || d.Limiter == nil || d.Logger == nil {
		return nil, errors.New("chat: missing dependency")
	}
	miniAppURLs, err := miniapp.NewURLs(cfg.PublicOrigin)
	if err != nil {
		return nil, err
	}
	s := &Service{
		phones: phone.NewHasher(cfg.PhoneKey),
		pool:   d.Pool, cfg: cfg, ids: d.IDs, previews: d.Previews, media: d.Media, limiter: d.Limiter, logger: d.Logger,
		operators: map[int64]bool{}, onlineCounts: map[onlineKey]onlineEntry{}, searcher: d.Searcher, miniAppURLs: miniAppURLs,
	}
	if s.searcher == nil {
		s.searcher = search.NewPostgres(d.Pool)
	}
	for _, id := range cfg.Operators {
		if id <= 0 {
			return nil, errors.New("chat: operator user ids must be positive")
		}
		s.operators[id] = true
	}
	s.stopCtx, s.stopAll = context.WithCancel(context.Background())
	s.dispatch = newDispatcher(s)
	return s, nil
}

func (s *Service) mediaEnabled() bool {
	return s.media != nil
}

// Config returns the effective configuration.
func (s *Service) Config() Config {
	return s.cfg
}

// SetRealtime connects the gateway; until then deliveries are dropped and
// clients rely on GetDifference.
func (s *Service) SetRealtime(sink Sink, presence Presence) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sink = sink
	s.presence = presence
}

// SetCommitObserver registers fn, called after every commit that wrote
// outbox rows. It must not block: the bot update consumer only wakes up.
func (s *Service) SetCommitObserver(fn func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.committed = fn
}

func (s *Service) commitObserver() func() {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.committed
}

func (s *Service) realtime() (Sink, Presence) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.sink, s.presence
}

// Epoch returns the cached server_epoch.
func (s *Service) Epoch() int64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.epoch
}

// LoadEpoch reads server_epoch; when it changed since the last read every
// socket is asked to resync.
func (s *Service) LoadEpoch(ctx context.Context) error {
	var epoch int64
	if err := s.pool.QueryRow(ctx, `SELECT server_epoch FROM server_meta`).Scan(&epoch); err != nil {
		return fmt.Errorf("chat: read server epoch: %w", err)
	}
	s.mu.Lock()
	changed := s.epoch != 0 && s.epoch != epoch
	s.epoch = epoch
	sink := s.sink
	s.mu.Unlock()
	if changed {
		s.logger.Warn("server epoch changed; asking every client to resync", "epoch", epoch)
		if sink != nil {
			sink.ResyncAll(appv1.ResyncReason_RESYNC_REASON_EPOCH_CHANGED)
		}
	}
	return nil
}

// Start loads the epoch and starts the dispatcher; Run* loops are started
// by the caller. Stop drains the dispatcher.
func (s *Service) Start(ctx context.Context) error {
	if err := s.LoadEpoch(ctx); err != nil {
		return err
	}
	if err := s.EnsurePartitions(ctx); err != nil {
		return err
	}
	s.dispatch.start()
	s.startBuiltinStickers()
	return nil
}

// Stop cancels background link preview fetches, waits for them and drains
// queued deliveries.
func (s *Service) Stop() {
	s.stopAll()
	s.background.Wait()
	s.dispatch.stop()
}

// ----------------------------------------------------------------- errors

func errInvalid(format string, args ...any) error {
	return connect.NewError(connect.CodeInvalidArgument, fmt.Errorf(format, args...))
}

func errNotFound(what string) error {
	return connect.NewError(connect.CodeNotFound, fmt.Errorf("%s not found", what))
}

func errDenied(format string, args ...any) error {
	return connect.NewError(connect.CodePermissionDenied, fmt.Errorf(format, args...))
}

func errPrecondition(format string, args ...any) error {
	return connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf(format, args...))
}

func isNotFound(err error) bool {
	return err != nil && connect.CodeOf(err) == connect.CodeNotFound
}

func errRateLimited() error {
	return connect.NewError(connect.CodeResourceExhausted, errors.New("too many requests; slow down"))
}

// ----------------------------------------------------------- rate limits

// Rate limit rules per user (stage 1 values, tuned in load tests).
var (
	limitSend    = ratelimit.Rule{Rate: 5, Burst: 30}
	limitWrite   = ratelimit.Rule{Rate: 5, Burst: 30}
	limitCreate  = ratelimit.Rule{Rate: 1.0 / 6, Burst: 10}
	limitTopic   = ratelimit.Rule{Rate: 1.0 / 6, Burst: 10}
	limitJoin    = ratelimit.Rule{Rate: 1.0 / 5, Burst: 10}
	limitReport  = ratelimit.Rule{Rate: 1.0 / 360, Burst: 10}
	limitPreview = ratelimit.Rule{Rate: 1, Burst: 20}
	// limitMentionAll: one "@all" per sender and group every five minutes; one over it is sent mentioning nobody.
	limitMentionAll = ratelimit.Rule{Rate: 1.0 / 300, Burst: 1}
	limitSearch     = ratelimit.Rule{Rate: 1, Burst: 20}
	// limitInline: inline queries (the client asks as the user types).
	limitInline = ratelimit.Rule{Rate: 2, Burst: 20}
	// User search of an account younger than youngSearchAge: looking people
	// up is what a fresh spam account does first.
	limitSearchYoung = ratelimit.Rule{Rate: 0.2, Burst: 10}
	// Message search: one call per pause in typing, plus paging.
	limitMessageSearch = ratelimit.Rule{Rate: 2, Burst: 30}
	// Feedback from Settings: a few in a row, then one a minute.
	limitFeedback = ratelimit.Rule{Rate: 1.0 / 60, Burst: 5}
	// Client error reports per user or address: one load's worth (the app
	// sends at most 5), then one a minute.
	limitClientError = ratelimit.Rule{Rate: 1.0 / 60, Burst: 10}
)

type botCallKey struct{}

// AsBot marks ctx as a Bot API call of botID. The Bot API already applied
// the bot's rate limit tier (calls, sends, sends per chat), so the per-user
// buckets above do not apply to botID on this ctx; every other rule
// (membership, permissions, consent, blocks) does.
func AsBot(ctx context.Context, botID int64) context.Context {
	return context.WithValue(ctx, botCallKey{}, botID)
}

func (s *Service) allow(ctx context.Context, rule ratelimit.Rule, bucket string, userID int64) error {
	if botID, ok := ctx.Value(botCallKey{}).(int64); ok && botID == userID {
		return nil // the Bot API applied the bot's tier
	}
	if !s.limiter.Allow(rule, fmt.Sprintf("%s:%d", bucket, userID)) {
		return errRateLimited()
	}
	return nil
}

// ------------------------------------------------------------ transactions

// querier is a pool or a transaction.
type querier interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// inTx runs fn in a transaction; on commit the collected events go to the
// dispatcher. A serialization or deadlock failure is retried a few times.
// The returned txn carries the caller's log positions (txn.ack).
func (s *Service) inTx(ctx context.Context, fn func(t *txn) error) (*txn, error) {
	const attempts = 3
	var err error
	for range attempts {
		var t *txn
		err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
			t = &txn{tx: tx, s: s, epoch: s.Epoch()}
			if err := fn(t); err != nil {
				return err
			}
			return t.flush(ctx)
		})
		if err == nil {
			for _, ev := range t.events {
				s.dispatch.enqueue(ev)
			}
			if fn := s.commitObserver(); fn != nil && len(t.events) > 0 {
				fn()
			}
			return t, nil
		}
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || (pgErr.Code != "40P01" && pgErr.Code != "40001") {
			return nil, err
		}
		s.logger.Warn("transaction retried", "sqlstate", pgErr.Code)
	}
	return nil, err
}
