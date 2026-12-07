package kb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"app.local/server/internal/sealbox"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// The security news (ADR 0037, 0039; in the Knowledge Base since ADR 0040):
// what the owner's own tunelo machine read in the owner's Telegram groups
// and scored, in kb.intel_items. The machine hands items over
// (AddIntel, through the MCP tool kb_intel_add_items); the server checks
// the bounds and the thresholds again and decides the band itself, so a
// machine cannot make an unverified or merely interesting item hot. The web
// lists, marks read and deletes them; the owner's AI reads them back through
// read-only tools that never change the read mark.
//
// Every query goes through the owner: an item of someone else is
// ErrNotFound, never "exists but not yours". The text was written by
// strangers: it is sealed at rest with package sealbox (the knowledge base
// keeps no other encryption), bound to the owner and the item key, and
// never logged.

// Thresholds and bounds of the security news.
const (
	// IntelDigestMin: at or above this score (0 to 1) an item is worth the
	// digest; below it the item is still kept, in the low band: the owner
	// chose the groups, so every message of theirs is kept and the score only
	// ranks it.
	IntelDigestMin = 0.6
	// IntelHotMin: at or above this score an owner-related, sourced item is
	// hot.
	IntelHotMin = 0.9
	// IntelBatchMax is the most items one AddIntel call carries.
	IntelBatchMax = 20
	// IntelKeepFor is how long an item stays from the last time a group
	// mentioned it.
	IntelKeepFor = 30 * 24 * time.Hour
	// IntelCap is the most items one owner keeps; the least recently
	// mentioned go first.
	IntelCap = 500

	intelTextPurpose    = "intel item text"
	intelKeyMinRunes    = 8
	intelKeyMaxRunes    = 64
	intelTextMaxRunes   = 1500
	intelCVEsMax        = 10
	intelCVEMaxRunes    = 32
	intelEntitiesMax    = 20
	intelEntityMaxRunes = 60
	intelHostsMax       = 10
	intelHostMaxRunes   = 100
	intelChatCountMax   = 100
)

// The values of the enumerated columns.
const (
	IntelOwn        = "own"
	IntelTrend      = "trend"
	IntelSourced    = "sourced"
	IntelUnverified = "unverified"
	IntelHot        = "hot"
	IntelDigest     = "digest"
	IntelLow        = "low"
)

// errIntelNoKey: EnableIntel was not called, so no text can be sealed.
var errIntelNoKey = errors.New("kb: security news texts have no key (EnableIntel)")

// IntelNotifier tells the owner about hot items ids, each of them theirs
// (the «Tình báo» bot sends each item in its chat; without the bot, package
// push sends one general line, never the news itself). It runs after the
// commit; an error leaves the items unannounced, so the next hand-over
// tries again, and the notifier must be idempotent per item.
type IntelNotifier interface {
	NotifyIntelHot(ctx context.Context, userID int64, ids []int64) error
}

// IntelConfig sets up the security news texts and pushes.
type IntelConfig struct {
	// SessionKey (at least 32 bytes) seals the texts; SessionKeyPrevious
	// still opens texts sealed before a key rotation.
	SessionKey         []byte
	SessionKeyPrevious []byte
	// Notifier tells the owner about hot items; nil tells nothing.
	Notifier IntelNotifier
}

type intelConfig struct {
	box      *sealbox.Box
	notifier IntelNotifier
}

// EnableIntel sets up the key of the security news texts and the push of
// hot news. Without it nothing can be handed over and kept texts read as
// unreadable.
func (s *Service) EnableIntel(cfg IntelConfig) error {
	box, err := intelTextBox(cfg.SessionKey, cfg.SessionKeyPrevious)
	if err != nil {
		return err
	}
	s.intel = &intelConfig{box: box, notifier: cfg.Notifier}
	return nil
}

func intelTextBox(sessionKey, previousKey []byte) (*sealbox.Box, error) {
	var previous [][]byte
	if len(previousKey) > 0 {
		previous = append(previous, previousKey)
	}
	box, err := sealbox.New(sessionKey, intelTextPurpose, previous...)
	if err != nil {
		return nil, fmt.Errorf("kb: security news text key: %w", err)
	}
	return box, nil
}

// intelAAD binds a sealed text to its owner and item key: a row copied to
// another owner or key does not open.
func intelAAD(owner int64, key string) []byte {
	return []byte("intel-item:" + strconv.FormatInt(owner, 10) + ":" + key)
}

// openIntel opens a sealed text; ok is false when it does not open (no key
// or a lost one).
func (s *Service) openIntel(owner int64, key string, sealed []byte) (string, bool) {
	if s.intel == nil {
		return "", false
	}
	plain, err := s.intel.box.Open(sealed, intelAAD(owner, key))
	if err != nil {
		return "", false
	}
	return string(plain), true
}

// IntelInput is one piece of news as the owner's machine hands it over.
type IntelInput struct {
	Key      string `json:"key"`
	Category string `json:"category"`
	Trust    string `json:"trust"`
	// Score is the machine's weight, 0 to 1.
	Score       float64   `json:"score"`
	Text        string    `json:"text"`
	CVEs        []string  `json:"cves"`
	Entities    []string  `json:"entities"`
	LinkHosts   []string  `json:"link_hosts"`
	ChatCount   int       `json:"chat_count"`
	FirstSeenAt time.Time `json:"first_seen_at"`
	LastSeenAt  time.Time `json:"last_seen_at"`
}

// IntelItem is a kept piece of news (its JSON is the data export's).
type IntelItem struct {
	ID       int64  `json:"id"`
	Category string `json:"category"`
	Band     string `json:"band"`
	Trust    string `json:"trust"`
	// Score is 0 to 100.
	Score int `json:"score"`
	// Text is "" with Unreadable when it no longer opens.
	Text        string     `json:"text"`
	Unreadable  bool       `json:"unreadable,omitempty"`
	CVEs        []string   `json:"cves"`
	Entities    []string   `json:"entities"`
	LinkHosts   []string   `json:"link_hosts"`
	ChatCount   int        `json:"chat_count"`
	FirstSeenAt time.Time  `json:"first_seen_at"`
	LastSeenAt  time.Time  `json:"last_seen_at"`
	ReadAt      *time.Time `json:"read_at"`
	CreatedAt   time.Time  `json:"created_at"`
}

// IntelAdded says what AddIntel did.
type IntelAdded struct {
	// Kept items were stored or updated.
	Kept int `json:"kept"`
	// Rejected is always 0: every item is kept since the low band (a
	// machine before it still reads the field).
	Rejected int `json:"rejected"`
	// Hot counts the kept items that are hot and not yet announced.
	Hot int `json:"hot"`
	// announce are those items (not part of the stored answer).
	announce []int64
}

// IntelBandOf is the band an item earns: low below the digest threshold.
// Only an owner-related, sourced item of score IntelHotMin or more is hot:
// an unverified item never is.
func IntelBandOf(category, trust string, score float64) string {
	if score < IntelDigestMin {
		return IntelLow
	}
	if category == IntelOwn && trust == IntelSourced && score >= IntelHotMin {
		return IntelHot
	}
	return IntelDigest
}

// intelLine checks a short single-line value: valid UTF-8, no control
// characters, min to max characters after trimming.
func intelLine(field, raw string, minRunes, maxRunes int) (string, error) {
	v := strings.TrimSpace(raw)
	if !utf8.ValidString(v) || strings.IndexFunc(v, unicode.IsControl) >= 0 {
		return "", invalid("%s must be valid text without control characters", field)
	}
	if n := utf8.RuneCountInString(v); n < minRunes || n > maxRunes {
		return "", invalid("%s must be %d to %d characters", field, minRunes, maxRunes)
	}
	return v, nil
}

func intelList(field string, raw []string, maxItems, maxRunes int) ([]string, error) {
	if len(raw) > maxItems {
		return nil, invalid("%s holds at most %d values", field, maxItems)
	}
	out := make([]string, 0, len(raw))
	for _, v := range raw {
		c, err := intelLine(field, v, 1, maxRunes)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, nil
}

// check validates an input item and normalizes it in place.
func (in *IntelInput) check() error {
	var err error
	if in.Key, err = intelLine("key", in.Key, intelKeyMinRunes, intelKeyMaxRunes); err != nil {
		return err
	}
	if in.Category != IntelOwn && in.Category != IntelTrend {
		return invalid("category must be own or trend")
	}
	if in.Trust != IntelSourced && in.Trust != IntelUnverified {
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
	if n := utf8.RuneCountInString(in.Text); n < 1 || n > intelTextMaxRunes {
		return invalid("text must be 1 to %d characters", intelTextMaxRunes)
	}
	if in.CVEs, err = intelList("cves", in.CVEs, intelCVEsMax, intelCVEMaxRunes); err != nil {
		return err
	}
	if in.Entities, err = intelList("entities", in.Entities, intelEntitiesMax, intelEntityMaxRunes); err != nil {
		return err
	}
	if in.LinkHosts, err = intelList("linkHosts", in.LinkHosts, intelHostsMax, intelHostMaxRunes); err != nil {
		return err
	}
	if in.ChatCount == 0 {
		in.ChatCount = 1
	}
	if in.ChatCount < 1 || in.ChatCount > intelChatCountMax {
		return invalid("chatCount must be 1 to %d", intelChatCountMax)
	}
	if in.FirstSeenAt.Unix() <= 0 || in.LastSeenAt.Unix() <= 0 {
		return invalid("firstSeenAt and lastSeenAt are required")
	}
	if in.FirstSeenAt.After(in.LastSeenAt) {
		in.FirstSeenAt = in.LastSeenAt
	}
	return nil
}

// AddIntel keeps the items at or above the digest threshold for v; an item
// sent again with the same key updates its row (the earliest first and
// latest last mention, the most groups). An item that becomes hot is unread
// and unannounced again; otherwise what the owner did with it stays. The
// whole batch is checked before anything is written. opID makes the call
// run once (see once). Hot items not yet announced are pushed to the owner
// once, as one general line.
func (s *Service) AddIntel(ctx context.Context, v Viewer, items []IntelInput, opID string) (IntelAdded, error) {
	if v.guest() {
		return IntelAdded{}, ErrForbidden
	}
	if s.intel == nil {
		return IntelAdded{}, errIntelNoKey
	}
	if len(items) == 0 || len(items) > IntelBatchMax {
		return IntelAdded{}, invalid("send 1 to %d items", IntelBatchMax)
	}
	for i := range items {
		if err := items[i].check(); err != nil {
			return IntelAdded{}, fmt.Errorf("item %d: %w", i+1, err)
		}
	}
	var res IntelAdded
	err := s.write(ctx, OpContent, func(tx pgx.Tx) error {
		if err := s.writer(ctx, tx, v); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('kb:intel:' || $1::bigint::text, 0))`, v.UserID); err != nil {
			return fmt.Errorf("kb: lock security news: %w", err)
		}
		var err error
		res, err = once(ctx, tx, v.UserID, opID, "intel_add", items, func() (IntelAdded, error) {
			return s.addIntel(ctx, tx, v.UserID, items)
		})
		return err
	})
	if err != nil {
		return IntelAdded{}, err
	}
	s.announceIntel(ctx, v.UserID, res.announce)
	return res, nil
}

func (s *Service) addIntel(ctx context.Context, tx pgx.Tx, owner int64, items []IntelInput) (IntelAdded, error) {
	var res IntelAdded
	now := s.now()
	for _, in := range items {
		band := IntelBandOf(in.Category, in.Trust, in.Score)
		sealed := s.intel.box.Seal([]byte(in.Text), intelAAD(owner, in.Key))
		var id int64
		var announce bool
		// In DO UPDATE, i.<column> is the row before the update.
		if err := tx.QueryRow(ctx, `
			INSERT INTO kb.intel_items AS i (owner_id, item_key, category, band, trust, score, text_sealed, cves, entities, link_hosts,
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
			owner, in.Key, in.Category, band, in.Trust, int(math.Round(in.Score*100)), sealed, in.CVEs, in.Entities, in.LinkHosts,
			in.ChatCount, in.FirstSeenAt, in.LastSeenAt, now).Scan(&id, &announce); err != nil {
			return IntelAdded{}, fmt.Errorf("kb: keep security news: %w", err)
		}
		res.Kept++
		if announce {
			res.announce = append(res.announce, id)
		}
	}
	res.Hot = len(res.announce)
	// The owner's oldest go: past IntelKeepFor, then beyond IntelCap.
	if _, err := tx.Exec(ctx, `DELETE FROM kb.intel_items WHERE owner_id = $1 AND last_seen_at < $2`, owner, now.Add(-IntelKeepFor)); err != nil {
		return IntelAdded{}, fmt.Errorf("kb: prune security news: %w", err)
	}
	if _, err := tx.Exec(ctx, `
		DELETE FROM kb.intel_items WHERE id IN (
			SELECT id FROM kb.intel_items WHERE owner_id = $1 ORDER BY last_seen_at DESC, id DESC OFFSET $2)`, owner, IntelCap); err != nil {
		return IntelAdded{}, fmt.Errorf("kb: prune security news: %w", err)
	}
	return res, nil
}

// announceIntel tells the owner, once, about the hot items ids (see
// IntelNotifier). The items are then marked announced, so each hot item is
// announced at most once. A failed notice leaves them unannounced: the next
// hand-over tries again.
func (s *Service) announceIntel(ctx context.Context, owner int64, ids []int64) {
	if len(ids) == 0 || s.intel.notifier == nil {
		return
	}
	if err := s.intel.notifier.NotifyIntelHot(ctx, owner, ids); err != nil {
		return
	}
	// Best effort: a failure here only means a later hand-over pushes again.
	_, _ = s.pool.Exec(ctx, `UPDATE kb.intel_items SET notified_at = $3 WHERE owner_id = $1 AND id = ANY($2) AND notified_at IS NULL`,
		owner, ids, s.now())
}

// pruneIntel drops every item last mentioned more than IntelKeepFor ago,
// for owners whose machine stopped sending (AddIntel prunes on each write).
// The housekeeping runs it.
func (s *Service) pruneIntel(ctx context.Context) (int64, error) {
	var n int64
	err := s.write(ctx, OpContent, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `DELETE FROM kb.intel_items WHERE last_seen_at < $1`, s.now().Add(-IntelKeepFor))
		if err != nil {
			return fmt.Errorf("kb: prune security news: %w", err)
		}
		n = tag.RowsAffected()
		return nil
	})
	return n, err
}

// IntelFilter narrows ListIntel. Since and Until bound the last mention.
type IntelFilter struct {
	// Band and Category: "" for any.
	Band       string
	Category   string
	UnreadOnly bool
	Since      *time.Time
	Until      *time.Time
}

func checkIntelBand(band string) error {
	if band != "" && band != IntelHot && band != IntelDigest && band != IntelLow {
		return invalid("band must be hot, digest or low")
	}
	return nil
}

func (f IntelFilter) check() error {
	if err := checkIntelBand(f.Band); err != nil {
		return err
	}
	if f.Category != "" && f.Category != IntelOwn && f.Category != IntelTrend {
		return invalid("category must be own or trend")
	}
	return nil
}

const intelColumns = `id, item_key, category, band, trust, score, text_sealed, cves, entities, link_hosts, chat_count,
	first_seen_at, last_seen_at, read_at, created_at`

func (s *Service) scanIntel(owner int64, row pgx.CollectableRow) (IntelItem, error) {
	var it IntelItem
	var key string
	var sealed []byte
	var score, chats int16
	if err := row.Scan(&it.ID, &key, &it.Category, &it.Band, &it.Trust, &score, &sealed, &it.CVEs, &it.Entities, &it.LinkHosts,
		&chats, &it.FirstSeenAt, &it.LastSeenAt, &it.ReadAt, &it.CreatedAt); err != nil {
		return IntelItem{}, err
	}
	it.Score, it.ChatCount = int(score), int(chats)
	var ok bool
	it.Text, ok = s.openIntel(owner, key, sealed)
	it.Unreadable = !ok
	return it, nil
}

// ListIntel returns v's items matching f, the most recently mentioned first
// (at most IntelCap). Reading changes nothing.
func (s *Service) ListIntel(ctx context.Context, v Viewer, f IntelFilter) ([]IntelItem, error) {
	if v.guest() {
		return nil, ErrForbidden
	}
	if err := f.check(); err != nil {
		return nil, err
	}
	var items []IntelItem
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		rows, err := tx.Query(ctx, `SELECT `+intelColumns+` FROM kb.intel_items
			WHERE owner_id = $1 AND ($2 = '' OR band = $2) AND ($3 = '' OR category = $3) AND (NOT $4 OR read_at IS NULL)
				AND ($5::timestamptz IS NULL OR last_seen_at >= $5) AND ($6::timestamptz IS NULL OR last_seen_at <= $6)
			ORDER BY last_seen_at DESC, id DESC LIMIT $7`,
			sc.viewer, f.Band, f.Category, f.UnreadOnly, f.Since, f.Until, IntelCap)
		if err != nil {
			return fmt.Errorf("kb: list security news: %w", err)
		}
		items, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (IntelItem, error) { return s.scanIntel(sc.viewer, r) })
		if err != nil {
			return fmt.Errorf("kb: list security news: %w", err)
		}
		return nil
	})
	return items, err
}

// GetIntel returns one item of v; ErrNotFound when it is not theirs.
// Reading changes nothing.
func (s *Service) GetIntel(ctx context.Context, v Viewer, id int64) (IntelItem, error) {
	if v.guest() {
		return IntelItem{}, ErrForbidden
	}
	if id <= 0 {
		return IntelItem{}, ErrNotFound
	}
	var it IntelItem
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		rows, err := tx.Query(ctx, `SELECT `+intelColumns+` FROM kb.intel_items WHERE owner_id = $1 AND id = $2`, sc.viewer, id)
		if err != nil {
			return fmt.Errorf("kb: get security news: %w", err)
		}
		it, err = pgx.CollectExactlyOneRow(rows, func(r pgx.CollectableRow) (IntelItem, error) { return s.scanIntel(sc.viewer, r) })
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("kb: get security news: %w", err)
		}
		return nil
	})
	return it, err
}

// CountIntelHot counts v's hot items not read yet (the banner).
func (s *Service) CountIntelHot(ctx context.Context, v Viewer) (int, error) {
	if v.guest() {
		return 0, ErrForbidden
	}
	var n int
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM kb.intel_items WHERE owner_id = $1 AND band = 'hot' AND read_at IS NULL`,
			sc.viewer).Scan(&n); err != nil {
			return fmt.Errorf("kb: count security news: %w", err)
		}
		return nil
	})
	return n, err
}

// intelWrite runs fn in a write of v, once per operation id.
func intelWrite[Req, Res any](ctx context.Context, s *Service, v Viewer, opID, kind string, req Req, fn func(tx pgx.Tx) (Res, error)) (Res, error) {
	var zero, res Res
	if v.guest() {
		return zero, ErrForbidden
	}
	err := s.write(ctx, OpContent, func(tx pgx.Tx) error {
		if err := s.writer(ctx, tx, v); err != nil {
			return err
		}
		var err error
		res, err = once(ctx, tx, v.UserID, opID, kind, req, func() (Res, error) { return fn(tx) })
		return err
	})
	if err != nil {
		return zero, err
	}
	return res, nil
}

// MarkIntelRead marks one item of v read (an item read already keeps its
// first read time); ErrNotFound when it is not theirs.
func (s *Service) MarkIntelRead(ctx context.Context, v Viewer, id int64, opID string) error {
	_, err := intelWrite(ctx, s, v, opID, "intel_read", id, func(tx pgx.Tx) (bool, error) {
		tag, err := tx.Exec(ctx, `UPDATE kb.intel_items SET read_at = coalesce(read_at, $3) WHERE owner_id = $1 AND id = $2`, v.UserID, id, s.now())
		if err != nil {
			return false, fmt.Errorf("kb: mark security news read: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return false, ErrNotFound
		}
		return true, nil
	})
	return err
}

// MarkAllIntelRead marks every unread item of v read, or only those of band
// (closing the hot news banner marks the hot ones), and returns how many.
func (s *Service) MarkAllIntelRead(ctx context.Context, v Viewer, band, opID string) (int, error) {
	if err := checkIntelBand(band); err != nil {
		return 0, err
	}
	return intelWrite(ctx, s, v, opID, "intel_read_all", band, func(tx pgx.Tx) (int, error) {
		tag, err := tx.Exec(ctx, `UPDATE kb.intel_items SET read_at = $3 WHERE owner_id = $1 AND read_at IS NULL AND ($2 = '' OR band = $2)`,
			v.UserID, band, s.now())
		if err != nil {
			return 0, fmt.Errorf("kb: mark security news read: %w", err)
		}
		return int(tag.RowsAffected()), nil
	})
}

// DeleteIntel deletes one item of v; ErrNotFound when it is not theirs.
// The machine may hand it over again later, which keeps it anew.
func (s *Service) DeleteIntel(ctx context.Context, v Viewer, id int64, opID string) error {
	_, err := intelWrite(ctx, s, v, opID, "intel_delete", id, func(tx pgx.Tx) (bool, error) {
		tag, err := tx.Exec(ctx, `DELETE FROM kb.intel_items WHERE owner_id = $1 AND id = $2`, v.UserID, id)
		if err != nil {
			return false, fmt.Errorf("kb: delete security news: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return false, ErrNotFound
		}
		return true, nil
	})
	return err
}

// exportIntel writes the account's security news into the export, texts
// opened (the export is the owner's own copy).
func (s *Service) exportIntel(ctx context.Context, tx pgx.Tx, sc scope, sink ExportSink) error {
	rows, err := tx.Query(ctx, `SELECT `+intelColumns+` FROM kb.intel_items WHERE owner_id = $1 ORDER BY id`, sc.viewer)
	if err != nil {
		return fmt.Errorf("kb: export security news: %w", err)
	}
	items, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (IntelItem, error) { return s.scanIntel(sc.viewer, r) })
	if err != nil {
		return fmt.Errorf("kb: export security news: %w", err)
	}
	if items == nil {
		items = []IntelItem{}
	}
	w, err := sink.Text("kb/intel.json")
	if err != nil {
		return err
	}
	if err := json.NewEncoder(w).Encode(items); err != nil {
		return fmt.Errorf("kb: export security news: %w", err)
	}
	return nil
}

// ResealIntelTexts seals every security news text under sessionKey, opening
// it with sessionKey or previousKey (key rotation). A text neither opens is
// counted as unreadable; its item then shows without text until it is sent
// again.
func ResealIntelTexts(ctx context.Context, pool *pgxpool.Pool, sessionKey, previousKey []byte) (sealbox.Count, error) {
	var n sealbox.Count
	box, err := intelTextBox(sessionKey, previousKey)
	if err != nil {
		return n, err
	}
	type row struct {
		id, owner int64
		key       string
		sealed    []byte
	}
	rows, err := pool.Query(ctx, `SELECT id, owner_id, item_key, text_sealed FROM kb.intel_items ORDER BY id`)
	if err != nil {
		return n, fmt.Errorf("kb: reseal security news: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
		var x row
		err := r.Scan(&x.id, &x.owner, &x.key, &x.sealed)
		return x, err
	})
	if err != nil {
		return n, fmt.Errorf("kb: reseal security news: %w", err)
	}
	for _, r := range list {
		out, changed, err := box.Reseal(r.sealed, intelAAD(r.owner, r.key))
		switch {
		case err != nil:
			n.Unreadable++
		case !changed:
			n.Current++
		default:
			// A newer hand-over meanwhile wins: only the text read is replaced.
			tag, err := pool.Exec(ctx, `UPDATE kb.intel_items SET text_sealed = $3 WHERE id = $1 AND text_sealed = $2`, r.id, r.sealed, out)
			if err != nil {
				return n, fmt.Errorf("kb: reseal security news: %w", err)
			}
			if tag.RowsAffected() == 1 {
				n.Resealed++
			}
		}
	}
	return n, nil
}

// NewsOwners lists the active accounts that hold security or architecture
// news, for the «Tình báo» bot's daily digests. It reads no text.
func (s *Service) NewsOwners(ctx context.Context) ([]int64, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT o.owner_id FROM (SELECT DISTINCT owner_id FROM kb.intel_items UNION SELECT DISTINCT owner_id FROM kb.arch_items) o
		JOIN public.users u ON u.id = o.owner_id
		WHERE u.tenant_id = $1 AND u.deletion_requested_at IS NULL AND u.deleted_at IS NULL
		ORDER BY o.owner_id`, s.tenantID)
	if err != nil {
		return nil, fmt.Errorf("kb: news owners: %w", err)
	}
	owners, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return nil, fmt.Errorf("kb: news owners: %w", err)
	}
	return owners, nil
}

// IsNewsOwner reports whether v holds security or architecture news or
// sources, which is who the «Tình báo» bot serves. It fails like every read
// while the knowledge base is closed (ErrClosed) or v cannot use it.
func (s *Service) IsNewsOwner(ctx context.Context, v Viewer) (bool, error) {
	if v.guest() {
		return false, ErrForbidden
	}
	var owner bool
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM kb.intel_items WHERE owner_id = $1)
			OR EXISTS (SELECT 1 FROM kb.arch_items WHERE owner_id = $1)
			OR EXISTS (SELECT 1 FROM kb.intel_sources WHERE owner_id = $1)
			OR EXISTS (SELECT 1 FROM kb.arch_sources WHERE owner_id = $1)`, sc.viewer).Scan(&owner); err != nil {
			return fmt.Errorf("kb: news owner: %w", err)
		}
		return nil
	})
	return owner, err
}
