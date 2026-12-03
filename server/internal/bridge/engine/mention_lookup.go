package engine

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"app.local/server/internal/bridge"
	"app.local/server/internal/ratelimit"
)

// A typed "@username" in a synced chat stays text when the other app did not say who it
// names (Telegram sends the person along only now and then). Tapping it asks here: the
// account looks the username up in the other app, and the person becomes one Chat knows,
// so the mention opens the same card as a mention by id.

// mentionUsername is what may be looked up: a Telegram-style username (a letter, then
// letters, digits and underscores, 4 to 32 in all). A phone number never is.
var mentionUsername = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]{3,31}$`)

// limitMentionLookup bounds the usernames an owner looks up by tapping mentions: each one
// not remembered asks the other app, which limits lookups by name.
var limitMentionLookup = ratelimit.Rule{Rate: 1.0 / 10, Burst: 20}

// mentionFound and mentionMissing are how long a looked-up username is remembered: a
// username can change hands, and one nobody holds may be taken.
const (
	mentionFound   = 6 * time.Hour
	mentionMissing = time.Hour
)

// mentionCache remembers looked-up usernames per account: the Chat user, 0 for nobody.
type mentionCache struct {
	mu      sync.Mutex
	entries map[string]mentionEntry
}

type mentionEntry struct {
	userID int64
	until  time.Time
}

func (c *mentionCache) get(key string, now time.Time) (int64, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[key]
	if !ok || now.After(e.until) {
		delete(c.entries, key)
		return 0, false
	}
	return e.userID, true
}

func (c *mentionCache) put(key string, userID int64, now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = map[string]mentionEntry{}
	}
	ttl := mentionFound
	if userID == 0 {
		ttl = mentionMissing
	}
	c.entries[key] = mentionEntry{userID: userID, until: now.Add(ttl)}
}

// ResolveMention is the Chat user a typed "@username" of the synced chat chatID names, as
// the owner's account of that chat finds them in the other app. ErrNotFound when the chat
// is not one of the owner's synced chats, the text is no username, or nobody holds it.
func (e *Engine) ResolveMention(ctx context.Context, owner, chatID int64, username string) (int64, error) {
	username = strings.TrimPrefix(username, "@")
	if !mentionUsername.MatchString(username) {
		return 0, ErrNotFound
	}
	var accountID int64
	err := e.db.pool.QueryRow(ctx, `
		SELECT x.account_id FROM external_chats x JOIN external_accounts a ON a.id = x.account_id
		WHERE x.chat_id = $1 AND a.owner_id = $2 ORDER BY x.account_id LIMIT 1`, chatID, owner).Scan(&accountID)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, ErrNotFound
	}
	if err != nil {
		return 0, fmt.Errorf("bridge: mention chat: %w", err)
	}
	key := fmt.Sprintf("%d:%s", accountID, strings.ToLower(username))
	if id, ok := e.mentions.get(key, time.Now()); ok {
		if id == 0 {
			return 0, ErrNotFound
		}
		return id, nil
	}
	a, err := e.ownedAccount(ctx, owner, accountID)
	if err != nil {
		return 0, err
	}
	finder, ok := e.adapters[a.Source].(bridge.PersonFinder)
	if !ok {
		return 0, ErrFeatureUnsupported
	}
	if a.Status == "stopped" {
		return 0, ErrNotFound
	}
	if e.limiter != nil && !e.limiter.Allow(limitMentionLookup, fmt.Sprintf("bridge-mention:%d", owner)) {
		return 0, fmt.Errorf("%w: too many mentions looked up", ErrRateLimited)
	}
	session, err := e.box.Open(a.Secret, bridge.SecretAAD(a.ID, a.OwnerID, a.Source))
	if err != nil {
		return 0, ErrNotFound
	}
	p, err := finder.FindPerson(ctx, bridge.Account{ID: fmt.Sprint(a.ID), Session: session, State: a.UpdateState}, "@"+username)
	var limit *bridge.RateLimitError
	switch {
	case errors.Is(err, bridge.ErrNoSuchPerson):
		e.mentions.put(key, 0, time.Now())
		return 0, ErrNotFound
	case errors.As(err, &limit):
		return 0, fmt.Errorf("%w: the other app asks to wait %v", ErrRateLimited, limit.RetryAfter)
	case err != nil:
		return 0, err
	}
	id, err := e.db.ensurePuppet(ctx, a, p)
	if err != nil {
		return 0, err
	}
	e.mentions.put(key, id, time.Now())
	return id, nil
}
