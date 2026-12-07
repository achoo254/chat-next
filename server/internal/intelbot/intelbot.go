// Package intelbot runs the «Tình báo» bot inside the api process: the one
// place where the owner reads the security news (kb.intel_items) and the
// architecture news (kb.arch_items) their tunelo machine collects. It sends
// each hot security item as it comes (kb.IntelNotifier), a daily digest of
// both at the owner's hour, the Monday link to the weekly architecture
// digest, and the sources the Advisor added (kb.ArchNotifier); it answers
// commands to search, review the week, manage the sources and the
// settings, and buttons to mark items read or turn a source off.
//
// Like the assistant, it is a system bot (botadmin.EnsureSystemBot, role
// intel): it reads its updates with botupdates.Poll and sends through the
// Bot API's in-process methods, so consent, blocks and rate limits apply.
// Unlike the assistant it opens no chat on its own at start: the chat is
// created when it first writes to an owner who has news. It serves only the
// owners of news (kb.IsNewsOwner), and every read and change goes through
// the knowledge base as the presser (kb.Viewer), so an item of someone else
// is never found. News texts were written by strangers: they are sent as
// plain text (format.go) and never logged.
package intelbot

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"app.local/server/internal/botadmin"
	"app.local/server/internal/botapi"
	"app.local/server/internal/botapi/wire"
	"app.local/server/internal/botupdates"
	"app.local/server/internal/brand"
	"app.local/server/internal/chat"
	"app.local/server/internal/kb"
	"app.local/server/internal/locale"
	"connectrpc.com/connect"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Timings of the update loop.
const (
	pollTimeout = botupdates.LongPollMax
	pollBatch   = 100
	retryAfter  = 2 * time.Second
	// attemptsMax: an update that keeps failing is skipped after this
	// many tries, so it cannot stall every later one.
	attemptsMax = 3
	// pendingTTL is how long a "add a source" press reads the owner's
	// next message as the source.
	pendingTTL = time.Hour
)

// Config wires the bot.
type Config struct {
	Chat    *chat.Service
	Admin   *botadmin.Service
	Updates *botupdates.Service
	API     *botapi.Service
	KB      *kb.Service
	// Pool holds the bot's settings and digest marks.
	Pool  *pgxpool.Pool
	Names brand.Names
	// Origin is the web app's origin; links to Knowledge documents start
	// with it.
	Origin string
	Logger *slog.Logger
	// Now is the clock (tests); nil is time.Now.
	Now func() time.Time
}

// Service is the «Tình báo» bot of one tenant.
type Service struct {
	cfg    Config
	copies map[string]copyText
	botID  int64

	mu sync.Mutex
	// pending: owners whose next message is a source to add, until when.
	pending map[int64]time.Time
	// tokens hold what does not fit in a button's callback data: long id
	// lists and search queries (in memory: a restart makes those buttons
	// expire).
	tokens map[string]tokenEntry
}

// New returns the bot; call Ensure before Run.
func New(cfg Config) (*Service, error) {
	if cfg.Chat == nil || cfg.Admin == nil || cfg.Updates == nil || cfg.API == nil || cfg.KB == nil || cfg.Pool == nil || cfg.Logger == nil {
		return nil, errors.New("intelbot: missing dependency")
	}
	if cfg.Origin == "" {
		return nil, errors.New("intelbot: missing web origin")
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &Service{cfg: cfg, copies: newCopies(cfg.Names), pending: map[int64]time.Time{}, tokens: map[string]tokenEntry{}}, nil
}

// Ensure creates or updates the bot's account.
func (s *Service) Ensure(ctx context.Context) error {
	bot, err := s.cfg.Admin.EnsureSystemBot(ctx, systemBot(s.cfg.Names))
	if err != nil {
		return err
	}
	s.botID = bot.ID
	return nil
}

// BotID is the bot's user id (0 before Ensure).
func (s *Service) BotID() int64 {
	return s.botID
}

// Run handles the bot's updates until ctx ends or the process shuts down.
// Updates are acknowledged once handled; a restart handles the rest again,
// and every effect is idempotent (sends carry a random_id derived from the
// update, marks and source changes can run twice).
func (s *Service) Run(ctx context.Context) {
	var offset int64
	attempts := map[int64]int{}
	for ctx.Err() == nil {
		list, err := s.cfg.Updates.Poll(ctx, s.botID, offset, pollBatch, pollTimeout)
		switch {
		case errors.Is(err, botupdates.ErrUnavailable), ctx.Err() != nil:
			return
		case err != nil:
			s.cfg.Logger.Error("intel bot could not read its updates", "err", err)
			sleep(ctx, retryAfter)
			continue
		}
		for _, u := range list {
			if err := s.handle(ctx, u); err != nil {
				if ctx.Err() != nil {
					return
				}
				attempts[u.ID]++
				if attempts[u.ID] < attemptsMax {
					s.cfg.Logger.Warn("intel bot update failed; retrying", "update_id", u.ID, "kind", u.Kind, "err", err)
					sleep(ctx, retryAfter)
					break
				}
				s.cfg.Logger.Error("intel bot skipped an update", "update_id", u.ID, "kind", u.Kind, "err", err)
			}
			delete(attempts, u.ID)
			offset = u.ID + 1
		}
	}
}

func sleep(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}

// handle reacts to one update: messages and button presses in private
// chats; everything else is ignored.
func (s *Service) handle(ctx context.Context, u botupdates.Update) error {
	switch u.Kind {
	case chat.BotUpdateMessage:
		var m wire.Message
		if err := json.Unmarshal(u.Payload, &m); err != nil {
			return fmt.Errorf("intelbot: decode message: %w", err)
		}
		if m.Chat.Type != "private" || m.From == nil || m.From.IsBot {
			return nil
		}
		return s.onMessage(ctx, u.ID, &m)
	case chat.BotUpdateCallback:
		var cb wire.Callback
		if err := json.Unmarshal(u.Payload, &cb); err != nil {
			return fmt.Errorf("intelbot: decode callback: %w", err)
		}
		if cb.Message.Chat.Type != "private" {
			return nil
		}
		return s.onButton(ctx, u.ID, &cb)
	default:
		return nil
	}
}

// access is whether user may use the bot: ok for an owner of news; else
// the line to answer (not an owner, or Knowledge closed).
func (s *Service) access(ctx context.Context, user int64, c copyText) (bool, string, error) {
	owner, err := s.cfg.KB.IsNewsOwner(ctx, kb.Viewer{UserID: user})
	switch {
	case errors.Is(err, kb.ErrClosed):
		return false, c.closed, nil
	case errors.Is(err, kb.ErrForbidden):
		return false, c.notOwner, nil
	case err != nil:
		return false, "", err
	case !owner:
		return false, c.notOwner, nil
	}
	return true, "", nil
}

// copyFor is the bot's text in the language userID's app shows.
func (s *Service) copyFor(ctx context.Context, userID int64) (copyText, error) {
	lang, err := s.cfg.Chat.UserLocale(ctx, userID)
	if err != nil {
		return copyText{}, err
	}
	c, ok := s.copies[lang]
	if !ok {
		c = s.copies[locale.Default]
	}
	return c, nil
}

// send posts plain text in chatID once per randomID. A user who blocked
// the bot meanwhile gets nothing, which is not an error (sent false).
func (s *Service) send(ctx context.Context, chatID, randomID int64, text string, markup *wire.ReplyMarkup) (bool, error) {
	seq, err := s.post(ctx, botapi.OutgoingMessage{ChatID: chatID, Text: text, ReplyMarkup: markup, RandomID: randomID})
	return seq != 0, err
}

// post sends m and returns the message's seq; 0 (and no error) when the
// user blocked the bot meanwhile.
func (s *Service) post(ctx context.Context, m botapi.OutgoingMessage) (int64, error) {
	sent, err := s.cfg.API.SendAsSystemBot(ctx, s.botID, m)
	if connect.CodeOf(err) == connect.CodePermissionDenied {
		s.cfg.Logger.Info("intel bot could not write", "chat_id", m.ChatID, "err", err)
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	return sent.GetSeq(), nil
}

// edit replaces a message of the bot; a message gone or a chat the user
// left is not an error.
func (s *Service) edit(ctx context.Context, chatID, seq int64, text string, markup *wire.ReplyMarkup) error {
	err := s.cfg.API.EditAsSystemBot(ctx, s.botID, chatID, seq, text, markup)
	switch connect.CodeOf(err) {
	case connect.CodeNotFound, connect.CodePermissionDenied:
		s.cfg.Logger.Info("intel bot could not edit", "chat_id", chatID, "seq", seq, "err", err)
		return nil
	}
	return err
}

// ownerChat is the bot's chat with owner for a message the bot starts,
// created (with notice consent) when they never had one; 0 when the owner
// deleted it.
func (s *Service) ownerChat(ctx context.Context, owner int64) (int64, error) {
	return s.cfg.Chat.BotNoticeChat(ctx, s.botID, owner)
}

// randomID derives a send's random_id (below 2^53, not 0) from what caused
// it, so handling the same cause twice sends once.
func randomID(parts ...any) int64 {
	var b strings.Builder
	b.WriteString("intelbot")
	for _, p := range parts {
		fmt.Fprintf(&b, ":%v", p)
	}
	sum := sha256.Sum256([]byte(b.String()))
	return int64(binary.BigEndian.Uint64(sum[:8])&(1<<53-1)) | 1
}

// setPending makes the owner's next message a source to add (on), or
// forgets it.
func (s *Service) setPending(user int64, on bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.cfg.Now()
	for id, until := range s.pending {
		if now.After(until) {
			delete(s.pending, id)
		}
	}
	if !on {
		delete(s.pending, user)
		return
	}
	s.pending[user] = now.Add(pendingTTL)
}

// isPending reports whether the owner's next message is a source to add.
func (s *Service) isPending(user int64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	until, ok := s.pending[user]
	return ok && !s.cfg.Now().After(until)
}
