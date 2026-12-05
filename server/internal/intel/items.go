package intel

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// Thresholds and bounds, as the previous home of the news had them
// (hanhtrinh-next docs/intel.md).
const (
	// DigestMin: at or above this score (0 to 1) an item is worth the
	// digest; below it nothing is kept.
	DigestMin = 0.6
	// HotMin: at or above this score an owner-related, sourced item is hot.
	HotMin = 0.9
	// BatchMax is the most items one AddItems call carries.
	BatchMax = 20
	// KeepFor is how long an item stays from the last time a group
	// mentioned it.
	KeepFor = 30 * 24 * time.Hour
	// Cap is the most items one owner keeps; the least recently mentioned
	// go first.
	Cap = 500

	keyMinRunes    = 8
	keyMaxRunes    = 64
	textMaxRunes   = 1500
	cvesMax        = 10
	cveMaxRunes    = 32
	entitiesMax    = 20
	entityMaxRunes = 60
	hostsMax       = 10
	hostMaxRunes   = 100
	chatCountMax   = 100
)

// The values of the enumerated columns.
const (
	CategoryOwn   = "own"
	CategoryTrend = "trend"
	TrustSourced  = "sourced"
	TrustUnproven = "unverified"
	BandHot       = "hot"
	BandDigest    = "digest"
)

// ItemInput is one piece of news as the owner's machine hands it over.
type ItemInput struct {
	Key      string
	Category string
	Trust    string
	// Score is the machine's weight, 0 to 1.
	Score       float64
	Text        string
	CVEs        []string
	Entities    []string
	LinkHosts   []string
	ChatCount   int
	FirstSeenAt time.Time
	LastSeenAt  time.Time
}

// Item is a kept piece of news.
type Item struct {
	ID       int64
	Category string
	Band     string
	Trust    string
	// Score is 0 to 100.
	Score int
	// Text is "" with Unreadable when it no longer opens (a lost key).
	Text        string
	Unreadable  bool
	CVEs        []string
	Entities    []string
	LinkHosts   []string
	ChatCount   int
	FirstSeenAt time.Time
	LastSeenAt  time.Time
	ReadAt      *time.Time
	CreatedAt   time.Time
}

// AddResult says what AddItems did.
type AddResult struct {
	// Kept items were stored or updated.
	Kept int `json:"kept"`
	// Rejected items were below the digest threshold: not kept.
	Rejected int `json:"rejected"`
	// Hot counts the kept items that are hot and not yet announced.
	Hot int `json:"hot"`
}

// BandOf is the band an item earns, or "" when it is below the digest
// threshold and must not be kept. Only an owner-related, sourced item of
// score HotMin or more is hot: an unverified item never is.
func BandOf(category, trust string, score float64) string {
	if score < DigestMin {
		return ""
	}
	if category == CategoryOwn && trust == TrustSourced && score >= HotMin {
		return BandHot
	}
	return BandDigest
}

// cleanLine checks a short single-line value: valid UTF-8, no control
// characters, 1 to max characters after trimming.
func cleanLine(field, raw string, minRunes, maxRunes int) (string, error) {
	v := strings.TrimSpace(raw)
	if !utf8.ValidString(v) || strings.IndexFunc(v, unicode.IsControl) >= 0 {
		return "", invalid("%s must be valid text without control characters", field)
	}
	if n := utf8.RuneCountInString(v); n < minRunes || n > maxRunes {
		return "", invalid("%s must be %d to %d characters", field, minRunes, maxRunes)
	}
	return v, nil
}

func cleanList(field string, raw []string, maxItems, maxRunes int) ([]string, error) {
	if len(raw) > maxItems {
		return nil, invalid("%s holds at most %d values", field, maxItems)
	}
	out := make([]string, 0, len(raw))
	for _, v := range raw {
		c, err := cleanLine(field, v, 1, maxRunes)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, nil
}

// check validates an input item and normalizes it in place.
func (in *ItemInput) check() error {
	var err error
	if in.Key, err = cleanLine("key", in.Key, keyMinRunes, keyMaxRunes); err != nil {
		return err
	}
	if in.Category != CategoryOwn && in.Category != CategoryTrend {
		return invalid("category must be own or trend")
	}
	if in.Trust != TrustSourced && in.Trust != TrustUnproven {
		return invalid("trust must be unverified or sourced")
	}
	if math.IsNaN(in.Score) || in.Score < 0 || in.Score > 1 {
		return invalid("score must be 0 to 1")
	}
	// The text keeps its lines; only its ends are trimmed.
	in.Text = strings.TrimSpace(in.Text)
	if !utf8.ValidString(in.Text) {
		return invalid("text must be valid UTF-8")
	}
	if n := utf8.RuneCountInString(in.Text); n < 1 || n > textMaxRunes {
		return invalid("text must be 1 to %d characters", textMaxRunes)
	}
	if in.CVEs, err = cleanList("cves", in.CVEs, cvesMax, cveMaxRunes); err != nil {
		return err
	}
	if in.Entities, err = cleanList("entities", in.Entities, entitiesMax, entityMaxRunes); err != nil {
		return err
	}
	if in.LinkHosts, err = cleanList("linkHosts", in.LinkHosts, hostsMax, hostMaxRunes); err != nil {
		return err
	}
	if in.ChatCount == 0 {
		in.ChatCount = 1
	}
	if in.ChatCount < 1 || in.ChatCount > chatCountMax {
		return invalid("chatCount must be 1 to %d", chatCountMax)
	}
	if in.FirstSeenAt.IsZero() || in.LastSeenAt.IsZero() || in.FirstSeenAt.Unix() <= 0 || in.LastSeenAt.Unix() <= 0 {
		return invalid("firstSeenAt and lastSeenAt are required")
	}
	if in.FirstSeenAt.After(in.LastSeenAt) {
		in.FirstSeenAt = in.LastSeenAt
	}
	return nil
}

// AddItems keeps the items at or above the digest threshold for owner; an
// item sent again with the same key updates its row (the earliest first
// and latest last mention, the most groups). An item that becomes hot is
// unread and unannounced again; otherwise what the owner did with it stays.
// The whole batch is checked before anything is written. Hot items not yet
// announced are pushed to the owner once, as one general line.
func (s *Service) AddItems(ctx context.Context, owner int64, items []ItemInput) (AddResult, error) {
	if err := s.check(owner); err != nil {
		return AddResult{}, err
	}
	if len(items) == 0 || len(items) > BatchMax {
		return AddResult{}, invalid("send 1 to %d items", BatchMax)
	}
	for i := range items {
		if err := items[i].check(); err != nil {
			return AddResult{}, fmt.Errorf("item %d: %w", i+1, err)
		}
	}
	var res AddResult
	var hot []int64
	now := s.now()
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := lockOwner(ctx, tx, owner); err != nil {
			return err
		}
		res, hot = AddResult{}, nil
		for _, in := range items {
			band := BandOf(in.Category, in.Trust, in.Score)
			if band == "" {
				res.Rejected++
				continue
			}
			id, announce, err := s.upsert(ctx, tx, owner, in, band, int(math.Round(in.Score*100)))
			if err != nil {
				return err
			}
			res.Kept++
			if announce {
				hot = append(hot, id)
			}
		}
		return prune(ctx, tx, owner, now)
	})
	if err != nil {
		return AddResult{}, err
	}
	res.Hot = len(hot)
	s.announce(ctx, owner, hot)
	return res, nil
}

// lockOwner serializes the writes of one owner, so the cap holds.
func lockOwner(ctx context.Context, tx pgx.Tx, owner int64) error {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('intel:items:' || $1::bigint::text, 0))`, owner); err != nil {
		return fmt.Errorf("intel: lock items: %w", err)
	}
	return nil
}

// upsert writes one checked item with its band and score (0 to 100). It
// reports the row and whether it is hot and not yet announced.
func (s *Service) upsert(ctx context.Context, tx pgx.Tx, owner int64, in ItemInput, band string, score int) (int64, bool, error) {
	sealed := s.box.Seal([]byte(in.Text), textAAD(owner, in.Key))
	var id int64
	var announce bool
	// In DO UPDATE, i.<column> is the row before the update.
	err := tx.QueryRow(ctx, `
		INSERT INTO intel.items AS i (owner_id, item_key, category, band, trust, score, text_sealed, cves, entities, link_hosts,
			chat_count, first_seen_at, last_seen_at, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
		ON CONFLICT (owner_id, item_key) DO UPDATE SET
			category = excluded.category, band = excluded.band, trust = excluded.trust, score = excluded.score,
			text_sealed = excluded.text_sealed, cves = excluded.cves, entities = excluded.entities, link_hosts = excluded.link_hosts,
			chat_count = greatest(i.chat_count, excluded.chat_count),
			first_seen_at = least(i.first_seen_at, excluded.first_seen_at),
			last_seen_at = greatest(i.last_seen_at, excluded.last_seen_at),
			read_at = CASE WHEN excluded.band = 'hot' AND i.band <> 'hot' THEN NULL ELSE i.read_at END,
			notified_at = CASE WHEN excluded.band = 'hot' AND i.band <> 'hot' THEN NULL ELSE i.notified_at END
		RETURNING id, band = 'hot' AND notified_at IS NULL`,
		owner, in.Key, in.Category, band, in.Trust, score, sealed, in.CVEs, in.Entities, in.LinkHosts,
		in.ChatCount, in.FirstSeenAt, in.LastSeenAt, s.now()).Scan(&id, &announce)
	if err != nil {
		return 0, false, fmt.Errorf("intel: keep item: %w", err)
	}
	return id, announce, nil
}

// prune drops the owner's items last mentioned more than KeepFor ago, then
// the least recently mentioned beyond Cap.
func prune(ctx context.Context, q querier, owner int64, now time.Time) error {
	if _, err := q.Exec(ctx, `DELETE FROM intel.items WHERE owner_id = $1 AND last_seen_at < $2`, owner, now.Add(-KeepFor)); err != nil {
		return fmt.Errorf("intel: prune old items: %w", err)
	}
	if _, err := q.Exec(ctx, `
		DELETE FROM intel.items WHERE id IN (
			SELECT id FROM intel.items WHERE owner_id = $1 ORDER BY last_seen_at DESC, id DESC OFFSET $2)`, owner, Cap); err != nil {
		return fmt.Errorf("intel: prune items over the cap: %w", err)
	}
	return nil
}

// PruneExpired drops every item last mentioned more than KeepFor ago, for
// owners whose machine stopped sending (AddItems prunes on each write).
func (s *Service) PruneExpired(ctx context.Context) (int64, error) {
	tag, err := s.pool.Exec(ctx, `DELETE FROM intel.items WHERE last_seen_at < $1`, s.now().Add(-KeepFor))
	if err != nil {
		return 0, fmt.Errorf("intel: prune expired items: %w", err)
	}
	return tag.RowsAffected(), nil
}

// Run prunes expired items every hour until ctx ends.
func (s *Service) Run(ctx context.Context) {
	tick := time.NewTicker(time.Hour)
	defer tick.Stop()
	for {
		if n, err := s.PruneExpired(ctx); err != nil && ctx.Err() == nil {
			s.logger.Warn("security news prune failed", "err", err)
		} else if n > 0 {
			s.logger.Info("security news pruned", "items", n)
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

// Filter narrows List. Since and Until bound the last mention.
type Filter struct {
	// Band and Category: "" for any.
	Band       string
	Category   string
	UnreadOnly bool
	Since      *time.Time
	Until      *time.Time
}

func (f Filter) check() error {
	if f.Band != "" && f.Band != BandHot && f.Band != BandDigest {
		return invalid("band must be hot or digest")
	}
	if f.Category != "" && f.Category != CategoryOwn && f.Category != CategoryTrend {
		return invalid("category must be own or trend")
	}
	return nil
}

const itemColumns = `id, item_key, category, band, trust, score, text_sealed, cves, entities, link_hosts, chat_count,
	first_seen_at, last_seen_at, read_at, created_at`

// scanItem reads a row of itemColumns and opens its text.
func (s *Service) scanItem(owner int64, row pgx.CollectableRow) (Item, error) {
	var it Item
	var key string
	var sealed []byte
	var score, chats int16
	if err := row.Scan(&it.ID, &key, &it.Category, &it.Band, &it.Trust, &score, &sealed, &it.CVEs, &it.Entities, &it.LinkHosts,
		&chats, &it.FirstSeenAt, &it.LastSeenAt, &it.ReadAt, &it.CreatedAt); err != nil {
		return Item{}, err
	}
	it.Score, it.ChatCount = int(score), int(chats)
	plain, err := s.box.Open(sealed, textAAD(owner, key))
	if err != nil {
		it.Unreadable = true
	} else {
		it.Text = string(plain)
	}
	return it, nil
}

// List returns the owner's items matching f, the most recently mentioned
// first (at most Cap). Reading changes nothing.
func (s *Service) List(ctx context.Context, owner int64, f Filter) ([]Item, error) {
	if err := s.check(owner); err != nil {
		return nil, err
	}
	if err := f.check(); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT `+itemColumns+` FROM intel.items
		WHERE owner_id = $1 AND ($2 = '' OR band = $2) AND ($3 = '' OR category = $3) AND (NOT $4 OR read_at IS NULL)
			AND ($5::timestamptz IS NULL OR last_seen_at >= $5) AND ($6::timestamptz IS NULL OR last_seen_at <= $6)
		ORDER BY last_seen_at DESC, id DESC LIMIT $7`,
		owner, f.Band, f.Category, f.UnreadOnly, f.Since, f.Until, Cap)
	if err != nil {
		return nil, fmt.Errorf("intel: list items: %w", err)
	}
	items, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Item, error) { return s.scanItem(owner, r) })
	if err != nil {
		return nil, fmt.Errorf("intel: list items: %w", err)
	}
	return items, nil
}

// Get returns one item of the owner; ErrNotFound when it is not theirs.
// Reading changes nothing.
func (s *Service) Get(ctx context.Context, owner, id int64) (Item, error) {
	if err := s.check(owner); err != nil {
		return Item{}, err
	}
	if id <= 0 {
		return Item{}, ErrNotFound
	}
	rows, err := s.pool.Query(ctx, `SELECT `+itemColumns+` FROM intel.items WHERE owner_id = $1 AND id = $2`, owner, id)
	if err != nil {
		return Item{}, fmt.Errorf("intel: get item: %w", err)
	}
	it, err := pgx.CollectExactlyOneRow(rows, func(r pgx.CollectableRow) (Item, error) { return s.scanItem(owner, r) })
	if errors.Is(err, pgx.ErrNoRows) {
		return Item{}, ErrNotFound
	}
	if err != nil {
		return Item{}, fmt.Errorf("intel: get item: %w", err)
	}
	return it, nil
}

// MarkRead marks one item of the owner read (an item read already keeps
// its first read time); ErrNotFound when it is not theirs.
func (s *Service) MarkRead(ctx context.Context, owner, id int64) error {
	if err := s.check(owner); err != nil {
		return err
	}
	tag, err := s.pool.Exec(ctx, `UPDATE intel.items SET read_at = coalesce(read_at, $3) WHERE owner_id = $1 AND id = $2`, owner, id, s.now())
	if err != nil {
		return fmt.Errorf("intel: mark read: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// MarkAllRead marks every unread item of the owner read, or only those of
// band (closing the hot news banner marks the hot ones). It returns how
// many it marked.
func (s *Service) MarkAllRead(ctx context.Context, owner int64, band string) (int, error) {
	if err := s.check(owner); err != nil {
		return 0, err
	}
	if err := (Filter{Band: band}).check(); err != nil {
		return 0, err
	}
	tag, err := s.pool.Exec(ctx, `UPDATE intel.items SET read_at = $3 WHERE owner_id = $1 AND read_at IS NULL AND ($2 = '' OR band = $2)`,
		owner, band, s.now())
	if err != nil {
		return 0, fmt.Errorf("intel: mark all read: %w", err)
	}
	return int(tag.RowsAffected()), nil
}

// Delete deletes one item of the owner; ErrNotFound when it is not theirs.
// The machine may send it again later, which keeps it anew.
func (s *Service) Delete(ctx context.Context, owner, id int64) error {
	if err := s.check(owner); err != nil {
		return err
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM intel.items WHERE owner_id = $1 AND id = $2`, owner, id)
	if err != nil {
		return fmt.Errorf("intel: delete item: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// UnreadHotCount counts the owner's hot items not read yet (the banner).
func (s *Service) UnreadHotCount(ctx context.Context, owner int64) (int, error) {
	if err := s.check(owner); err != nil {
		return 0, err
	}
	var n int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM intel.items WHERE owner_id = $1 AND band = 'hot' AND read_at IS NULL`, owner).Scan(&n); err != nil {
		return 0, fmt.Errorf("intel: count unread hot items: %w", err)
	}
	return n, nil
}
