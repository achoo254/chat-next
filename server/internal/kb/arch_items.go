package kb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"app.local/server/internal/sealbox"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// The architecture news (ADR 0042) in kb.arch_items: one row per original
// article, which the reader machine found in the architecture sources,
// scored and summarized. The machine hands items over (AddArchItems, through
// kb_arch_items_add); the same article from another source updates the row
// and counts the source. The web lists them and marks them read.
//
// The title and summary come from what strangers wrote: they are sealed at
// rest with package sealbox (each under its own purpose, bound to the owner
// and the item key) and never logged. Every query goes through the owner.

// Bounds of the architecture news.
const (
	// ArchItemsBatchMax is the most items one AddArchItems call carries.
	ArchItemsBatchMax = 20
	// ArchItemsPageMax is the most items one ListArchItems call returns.
	ArchItemsPageMax = 200
	// ArchItemsPageDefault is the page size when none is asked.
	ArchItemsPageDefault = 50
	// ArchMarkReadMax is the most ids one MarkArchItemsRead call names.
	ArchMarkReadMax = 500

	archTitlePurpose     = "arch item title"
	archOriginalPurpose  = "arch item original title"
	archSummaryPurpose   = "arch item summary"
	archItemTitleMax     = 200
	archItemSummaryMax   = 1500
	archItemURLMax       = 2048
	archItemSourcesMax   = 20
	archItemSourceCount  = 32767
	archItemSocialMax    = 1_000_000_000
	archItemKeyMinRunes  = 8
	archItemKeyMaxRunes  = 64
	archItemHostMaxRunes = 253
)

// The kinds of an item.
const (
	ArchItemPattern    = "pattern"
	ArchItemRelease    = "release"
	ArchItemCaseStudy  = "case_study"
	ArchItemDiscussion = "discussion"
)

// errArchNoKey: EnableArch was not called, so no text can be sealed.
var errArchNoKey = errors.New("kb: architecture news texts have no key (EnableArch)")

// ArchConfig sets up the architecture news texts.
type ArchConfig struct {
	// SessionKey (at least 32 bytes) seals the texts; SessionKeyPrevious
	// still opens texts sealed before a key rotation.
	SessionKey         []byte
	SessionKeyPrevious []byte
	// Notifier tells the owner of the sources the Advisor added; nil tells
	// nothing.
	Notifier ArchNotifier
}

// ArchNotifier tells the owner that the Advisor approved a new source (it
// went on trial): the «Tình báo» bot says so in its chat, with a button to
// drop it. It runs after the commit, best effort, and may run again for the
// same source when a call is retried, so it must be idempotent per source.
type ArchNotifier interface {
	NotifyArchSourceAdded(ctx context.Context, owner int64, src ArchSource) error
}

// archConfig holds the boxes of the texts: the title and summary shown (in
// Vietnamese once the reader translated the item) and the article's own title,
// and who is told of the sources the Advisor added.
type archConfig struct {
	title, summary, original *sealbox.Box
	notifier                 ArchNotifier
}

// EnableArch sets up the keys of the architecture news texts and who is
// told of new sources. Without it nothing can be handed over and kept texts
// read as unreadable.
func (s *Service) EnableArch(cfg ArchConfig) error {
	boxes, err := archTextBoxes(cfg.SessionKey, cfg.SessionKeyPrevious)
	if err != nil {
		return err
	}
	boxes.notifier = cfg.Notifier
	s.arch = boxes
	return nil
}

func archTextBoxes(sessionKey, previousKey []byte) (*archConfig, error) {
	var previous [][]byte
	if len(previousKey) > 0 {
		previous = append(previous, previousKey)
	}
	title, err := sealbox.New(sessionKey, archTitlePurpose, previous...)
	if err != nil {
		return nil, fmt.Errorf("kb: architecture news title key: %w", err)
	}
	summary, err := sealbox.New(sessionKey, archSummaryPurpose, previous...)
	if err != nil {
		return nil, fmt.Errorf("kb: architecture news summary key: %w", err)
	}
	original, err := sealbox.New(sessionKey, archOriginalPurpose, previous...)
	if err != nil {
		return nil, fmt.Errorf("kb: architecture news original title key: %w", err)
	}
	return &archConfig{title: title, summary: summary, original: original}, nil
}

// archAAD binds a sealed text to its owner and item key.
func archAAD(owner int64, key string) []byte {
	return []byte("arch-item:" + strconv.FormatInt(owner, 10) + ":" + key)
}

// ArchItemInput is one article as the reader machine hands it over.
type ArchItemInput struct {
	Key        string `json:"item_key"`
	Kind       string `json:"kind"`
	Title      string `json:"title"`
	Summary    string `json:"summary"`
	PrimaryURL string `json:"primary_url"`
	SourceID   int64  `json:"source_id"`
	// SocialScore is the network's own score (points, reactions).
	SocialScore int `json:"social_score"`
	// Score is the machine's weight, 0 to 100.
	Score  int       `json:"score"`
	SeenAt time.Time `json:"seen_at"`
	// host is the URL's host, set by check.
	host string
}

// ArchItem is a kept article.
type ArchItem struct {
	ID   int64  `json:"id"`
	Kind string `json:"kind"`
	// Title and Summary are "" with Unreadable when they no longer open.
	// Once the reader translated the item they are in Vietnamese and
	// OriginalTitle is the article's own title; "" until then.
	Title         string     `json:"title"`
	Summary       string     `json:"summary"`
	OriginalTitle string     `json:"original_title,omitempty"`
	Unreadable    bool       `json:"unreadable,omitempty"`
	PrimaryURL    string     `json:"primary_url"`
	PrimaryHost   string     `json:"primary_host"`
	SourceIDs     []int64    `json:"source_ids"`
	SourceCount   int        `json:"source_count"`
	SocialScore   int        `json:"social_score"`
	Score         int        `json:"score"`
	FirstSeenAt   time.Time  `json:"first_seen_at"`
	LastSeenAt    time.Time  `json:"last_seen_at"`
	ReadAt        *time.Time `json:"read_at"`
	CreatedAt     time.Time  `json:"created_at"`
}

// ArchItemsAdded says what AddArchItems did.
type ArchItemsAdded struct {
	// Added items are new rows; Merged ones updated an article kept already.
	Added  int `json:"added"`
	Merged int `json:"merged"`
}

func archItemKind(kind string) bool {
	switch kind {
	case ArchItemPattern, ArchItemRelease, ArchItemCaseStudy, ArchItemDiscussion:
		return true
	}
	return false
}

// archPrimaryURL checks the article's URL (http or https, with a host, no
// user information) and returns its host in lower case. An empty URL is a
// post without a link to an article, kept for its own words: "" and host "".
func archPrimaryURL(raw string) (string, string, error) {
	v := strings.TrimSpace(raw)
	if v == "" {
		return "", "", nil
	}
	if len(v) > archItemURLMax || !utf8.ValidString(v) || strings.ContainsAny(v, " \t\r\n") {
		return "", "", invalid("primary_url must be an http or https URL of at most %d characters", archItemURLMax)
	}
	u, err := url.Parse(v)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.User != nil {
		return "", "", invalid("primary_url must be an http or https URL without user information")
	}
	host := strings.ToLower(u.Hostname())
	if host == "" || utf8.RuneCountInString(host) > archItemHostMaxRunes {
		return "", "", invalid("primary_url must name a host")
	}
	return v, host, nil
}

func (in *ArchItemInput) check() error {
	var err error
	if in.Key, err = intelLine("item_key", in.Key, archItemKeyMinRunes, archItemKeyMaxRunes); err != nil {
		return err
	}
	if !archItemKind(in.Kind) {
		return invalid("kind must be pattern, release, case_study or discussion")
	}
	// A title past the limit is cut, not refused: it is a stranger's line.
	if in.Title, err = intelLine("title", cutRunes(strings.TrimSpace(in.Title), archItemTitleMax), 1, archItemTitleMax); err != nil {
		return err
	}
	// The summary keeps its lines; only its ends are trimmed.
	in.Summary = strings.TrimSpace(in.Summary)
	if !utf8.ValidString(in.Summary) {
		return invalid("summary must be valid UTF-8")
	}
	if n := utf8.RuneCountInString(in.Summary); n < 1 || n > archItemSummaryMax {
		return invalid("summary must be 1 to %d characters", archItemSummaryMax)
	}
	if in.PrimaryURL, in.host, err = archPrimaryURL(in.PrimaryURL); err != nil {
		return err
	}
	if in.SourceID <= 0 {
		return invalid("source_id must be a positive integer")
	}
	if in.SocialScore < 0 || in.SocialScore > archItemSocialMax {
		return invalid("social_score must be 0 to %d", archItemSocialMax)
	}
	if in.Score < 0 || in.Score > 100 {
		return invalid("score must be 0 to 100")
	}
	if in.SeenAt.Unix() <= 0 {
		return invalid("seen_at is required")
	}
	return nil
}

// cutRunes is v cut to at most maxRunes runes, its end trimmed.
func cutRunes(v string, maxRunes int) string {
	if utf8.RuneCountInString(v) <= maxRunes {
		return v
	}
	return strings.TrimSpace(string([]rune(v)[:maxRunes]))
}

// AddArchItems keeps the articles the reader machineID of v hands over. An
// article sent again with the same key updates its row: a new source is
// added to its sources and counted (at most archItemSourcesMax; the same
// source again, or one past that, counts nothing), the
// highest scores and the widest span of mentions stay, and the first title
// and summary stay: sealed again under the current key when they were sealed
// under the previous one, and replaced by the texts sent when they no longer
// open under either. Every source must be a source of v. The whole batch is
// checked before anything is written; opID makes the call run once.
func (s *Service) AddArchItems(ctx context.Context, v Viewer, machineID int64, items []ArchItemInput, opID string) (ArchItemsAdded, error) {
	if v.guest() {
		return ArchItemsAdded{}, ErrForbidden
	}
	if s.arch == nil {
		return ArchItemsAdded{}, errArchNoKey
	}
	if len(items) == 0 || len(items) > ArchItemsBatchMax {
		return ArchItemsAdded{}, invalid("send 1 to %d items", ArchItemsBatchMax)
	}
	sourceIDs := make([]int64, 0, len(items))
	for i := range items {
		if err := items[i].check(); err != nil {
			return ArchItemsAdded{}, fmt.Errorf("item %d: %w", i+1, err)
		}
		if !slices.Contains(sourceIDs, items[i].SourceID) {
			sourceIDs = append(sourceIDs, items[i].SourceID)
		}
	}
	type req struct {
		MachineID int64
		Items     []ArchItemInput
	}
	return archMachineWrite(ctx, s, v, machineID, opID, "arch_items_add", req{machineID, items}, func(tx pgx.Tx) (ArchItemsAdded, error) {
		var out ArchItemsAdded
		var known int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM kb.arch_sources WHERE owner_id = $1 AND id = ANY($2)`, v.UserID, sourceIDs).Scan(&known); err != nil {
			return out, fmt.Errorf("kb: architecture sources: %w", err)
		}
		if known != len(sourceIDs) {
			return out, invalid("source_id must name a source of this account")
		}
		now := s.now()
		for _, in := range items {
			aad := archAAD(v.UserID, in.Key)
			title := s.arch.title.Seal([]byte(in.Title), aad)
			summary := s.arch.summary.Seal([]byte(in.Summary), aad)
			keptTitle, keptSummary, err := s.archKeptTexts(ctx, tx, v.UserID, in.Key, title, summary)
			if err != nil {
				return out, err
			}
			var inserted bool
			// In DO UPDATE, i.<column> is the row before the update.
			if err := tx.QueryRow(ctx, `
				INSERT INTO kb.arch_items AS i (owner_id, item_key, kind, title_sealed, summary_sealed, primary_url, primary_host,
					source_ids, source_count, social_score, score, first_seen_at, last_seen_at, created_at)
				VALUES ($1, $2, $3, $4, $5, $6, $7, ARRAY[$8::bigint], 1, $9, $10, $11, $11, $12)
				ON CONFLICT (owner_id, item_key) DO UPDATE SET
					-- The source that brought the item, sending its post again (read anew),
					-- rewrites the texts; another source's copy of the same article keeps them.
					title_sealed = CASE WHEN $8::bigint = i.source_ids[1] THEN excluded.title_sealed ELSE coalesce($15, i.title_sealed) END,
					summary_sealed = CASE WHEN $8::bigint = i.source_ids[1] THEN excluded.summary_sealed ELSE coalesce($16, i.summary_sealed) END,
					-- Rewritten texts are the article's own again: the reader translates them anew.
					original_title_sealed = CASE WHEN $8::bigint = i.source_ids[1] THEN NULL ELSE i.original_title_sealed END,
					source_ids = CASE WHEN $8::bigint = ANY(i.source_ids) OR cardinality(i.source_ids) >= $13
						THEN i.source_ids ELSE i.source_ids || $8::bigint END,
					source_count = CASE WHEN $8::bigint = ANY(i.source_ids) OR cardinality(i.source_ids) >= $13
						THEN i.source_count ELSE least(i.source_count + 1, $14) END,
					social_score = greatest(i.social_score, excluded.social_score),
					score = greatest(i.score, excluded.score),
					first_seen_at = least(i.first_seen_at, excluded.first_seen_at),
					last_seen_at = greatest(i.last_seen_at, excluded.last_seen_at)
				RETURNING xmax = 0`,
				v.UserID, in.Key, in.Kind, title, summary, in.PrimaryURL, in.host, in.SourceID, in.SocialScore, in.Score, in.SeenAt, now,
				archItemSourcesMax, archItemSourceCount, keptTitle, keptSummary).Scan(&inserted); err != nil {
				return out, fmt.Errorf("kb: keep architecture news: %w", err)
			}
			if inserted {
				out.Added++
			} else {
				out.Merged++
			}
		}
		return out, nil
	})
}

// archKeptTexts is what a merge writes over the sealed title and summary of
// owner's item key, kept already: nil keeps a text sealed under the current
// key, a text sealed under the previous key is sealed again, and one that no
// longer opens is replaced by fresh (the texts just sent). Both nil when the
// item is new.
func (s *Service) archKeptTexts(ctx context.Context, tx pgx.Tx, owner int64, key string, freshTitle, freshSummary []byte) ([]byte, []byte, error) {
	var title, summary []byte
	err := tx.QueryRow(ctx, `SELECT title_sealed, summary_sealed FROM kb.arch_items WHERE owner_id = $1 AND item_key = $2 FOR UPDATE`,
		owner, key).Scan(&title, &summary)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, fmt.Errorf("kb: architecture news: %w", err)
	}
	aad := archAAD(owner, key)
	again := func(box *sealbox.Box, sealed, fresh []byte) []byte {
		out, changed, err := box.Reseal(sealed, aad)
		switch {
		case err != nil:
			return fresh
		case changed:
			return out
		}
		return nil
	}
	return again(s.arch.title, title, freshTitle), again(s.arch.summary, summary, freshSummary), nil
}

// ArchItemFilter narrows ListArchItems.
type ArchItemFilter struct {
	// Kind: "" for any.
	Kind       string
	UnreadOnly bool
	// BeforeID lists items older than this id; 0 from the newest.
	BeforeID int64
	// Limit: 0 for ArchItemsPageDefault, at most ArchItemsPageMax.
	Limit int
}

const archItemColumns = `id, item_key, kind, title_sealed, summary_sealed, primary_url, primary_host, source_ids, source_count, social_score,
	score, first_seen_at, last_seen_at, read_at, created_at, original_title_sealed`

func (s *Service) scanArchItem(owner int64, row pgx.CollectableRow) (ArchItem, error) {
	var it ArchItem
	var key string
	var title, summary, original []byte
	var sources, score int16
	if err := row.Scan(&it.ID, &key, &it.Kind, &title, &summary, &it.PrimaryURL, &it.PrimaryHost, &it.SourceIDs, &sources, &it.SocialScore,
		&score, &it.FirstSeenAt, &it.LastSeenAt, &it.ReadAt, &it.CreatedAt, &original); err != nil {
		return ArchItem{}, err
	}
	it.SourceCount, it.Score = int(sources), int(score)
	if s.arch == nil {
		it.Unreadable = true
		return it, nil
	}
	aad := archAAD(owner, key)
	t, terr := s.arch.title.Open(title, aad)
	m, merr := s.arch.summary.Open(summary, aad)
	if terr != nil || merr != nil {
		it.Unreadable = true
		return it, nil
	}
	it.Title, it.Summary = string(t), string(m)
	if original != nil {
		o, err := s.arch.original.Open(original, aad)
		if err != nil {
			it.Title, it.Summary, it.Unreadable = "", "", true
			return it, nil
		}
		it.OriginalTitle = string(o)
	}
	return it, nil
}

// ListArchItems returns v's items matching f, the newest first. Reading
// changes nothing.
func (s *Service) ListArchItems(ctx context.Context, v Viewer, f ArchItemFilter) ([]ArchItem, error) {
	if v.guest() {
		return nil, ErrForbidden
	}
	if f.Kind != "" && !archItemKind(f.Kind) {
		return nil, invalid("kind must be pattern, release, case_study or discussion")
	}
	if f.BeforeID < 0 || f.Limit < 0 || f.Limit > ArchItemsPageMax {
		return nil, invalid("before_id must not be negative and limit must be 0 to %d", ArchItemsPageMax)
	}
	if f.Limit == 0 {
		f.Limit = ArchItemsPageDefault
	}
	var items []ArchItem
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		rows, err := tx.Query(ctx, `SELECT `+archItemColumns+` FROM kb.arch_items
			WHERE owner_id = $1 AND ($2 = '' OR kind = $2) AND (NOT $3 OR read_at IS NULL) AND ($4 = 0 OR id < $4)
			ORDER BY id DESC LIMIT $5`, sc.viewer, f.Kind, f.UnreadOnly, f.BeforeID, f.Limit)
		if err != nil {
			return fmt.Errorf("kb: list architecture news: %w", err)
		}
		items, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (ArchItem, error) { return s.scanArchItem(sc.viewer, r) })
		if err != nil {
			return fmt.Errorf("kb: list architecture news: %w", err)
		}
		return nil
	})
	if items == nil && err == nil {
		items = []ArchItem{}
	}
	return items, err
}

// GetArchItem returns one item of v; ErrNotFound when it is not theirs.
// Reading changes nothing.
func (s *Service) GetArchItem(ctx context.Context, v Viewer, id int64) (ArchItem, error) {
	if v.guest() {
		return ArchItem{}, ErrForbidden
	}
	if id <= 0 {
		return ArchItem{}, ErrNotFound
	}
	var it ArchItem
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		rows, err := tx.Query(ctx, `SELECT `+archItemColumns+` FROM kb.arch_items WHERE owner_id = $1 AND id = $2`, sc.viewer, id)
		if err != nil {
			return fmt.Errorf("kb: get architecture news: %w", err)
		}
		it, err = pgx.CollectExactlyOneRow(rows, func(r pgx.CollectableRow) (ArchItem, error) { return s.scanArchItem(sc.viewer, r) })
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("kb: get architecture news: %w", err)
		}
		return nil
	})
	return it, err
}

// MarkArchItemsRead marks items of v read: those of ids, or every unread one
// with all. An item read already keeps its first read time; ids of someone
// else change nothing. It returns how many it marked.
func (s *Service) MarkArchItemsRead(ctx context.Context, v Viewer, ids []int64, all bool, opID string) (int, error) {
	if !all && (len(ids) == 0 || len(ids) > ArchMarkReadMax) {
		return 0, invalid("name 1 to %d items, or all", ArchMarkReadMax)
	}
	type req struct {
		IDs []int64
		All bool
	}
	return intelWrite(ctx, s, v, opID, "arch_read", req{ids, all}, func(tx pgx.Tx) (int, error) {
		tag, err := tx.Exec(ctx, `UPDATE kb.arch_items SET read_at = $4
			WHERE owner_id = $1 AND read_at IS NULL AND ($3 OR id = ANY($2))`, v.UserID, ids, all, s.now())
		if err != nil {
			return 0, fmt.Errorf("kb: mark architecture news read: %w", err)
		}
		return int(tag.RowsAffected()), nil
	})
}

// CountArchUnread counts v's unread items.
func (s *Service) CountArchUnread(ctx context.Context, v Viewer) (int, error) {
	if v.guest() {
		return 0, ErrForbidden
	}
	var n int
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM kb.arch_items WHERE owner_id = $1 AND read_at IS NULL`, sc.viewer).Scan(&n); err != nil {
			return fmt.Errorf("kb: count architecture news: %w", err)
		}
		return nil
	})
	return n, err
}

// exportArch writes the account's architecture sources and news into the
// export, texts opened (the export is the owner's own copy).
func (s *Service) exportArch(ctx context.Context, tx pgx.Tx, sc scope, sink ExportSink) error {
	list, err := s.archSourceList(ctx, tx, sc.viewer)
	if err != nil {
		return err
	}
	rows, err := tx.Query(ctx, `SELECT `+archItemColumns+` FROM kb.arch_items WHERE owner_id = $1 ORDER BY id`, sc.viewer)
	if err != nil {
		return fmt.Errorf("kb: export architecture news: %w", err)
	}
	items, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (ArchItem, error) { return s.scanArchItem(sc.viewer, r) })
	if err != nil {
		return fmt.Errorf("kb: export architecture news: %w", err)
	}
	if items == nil {
		items = []ArchItem{}
	}
	notes, err := exportArchNotes(ctx, tx, sc.viewer)
	if err != nil {
		return err
	}
	w, err := sink.Text("kb/arch.json")
	if err != nil {
		return err
	}
	body := struct {
		Keywords []string     `json:"keywords"`
		Sources  []ArchSource `json:"sources"`
		Items    []ArchItem   `json:"items"`
		// Notes say which document is which week's digest or topic's note.
		Notes []archNoteRow `json:"notes"`
	}{list.Keywords, list.Sources, items, notes}
	if err := json.NewEncoder(w).Encode(body); err != nil {
		return fmt.Errorf("kb: export architecture news: %w", err)
	}
	return nil
}

// ResealArchTexts seals every architecture news title, summary and original title under
// sessionKey, opening them with sessionKey or previousKey (key rotation). A
// text neither opens is counted as unreadable; its item then shows without
// text until it is handed over anew.
func ResealArchTexts(ctx context.Context, pool *pgxpool.Pool, sessionKey, previousKey []byte) (sealbox.Count, error) {
	var n sealbox.Count
	boxes, err := archTextBoxes(sessionKey, previousKey)
	if err != nil {
		return n, err
	}
	for _, part := range []struct {
		column string
		box    *sealbox.Box
	}{{"title_sealed", boxes.title}, {"summary_sealed", boxes.summary}, {"original_title_sealed", boxes.original}} {
		if err := resealArchColumn(ctx, pool, part.column, part.box, &n); err != nil {
			return n, err
		}
	}
	return n, nil
}

// resealArchColumn reseals one sealed column (a constant of this package).
func resealArchColumn(ctx context.Context, pool *pgxpool.Pool, column string, box *sealbox.Box, n *sealbox.Count) error {
	type row struct {
		id, owner int64
		key       string
		sealed    []byte
	}
	rows, err := pool.Query(ctx, `SELECT id, owner_id, item_key, `+column+` FROM kb.arch_items WHERE `+column+` IS NOT NULL ORDER BY id`)
	if err != nil {
		return fmt.Errorf("kb: reseal architecture news: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
		var x row
		err := r.Scan(&x.id, &x.owner, &x.key, &x.sealed)
		return x, err
	})
	if err != nil {
		return fmt.Errorf("kb: reseal architecture news: %w", err)
	}
	for _, r := range list {
		out, changed, err := box.Reseal(r.sealed, archAAD(r.owner, r.key))
		switch {
		case err != nil:
			n.Unreadable++
		case !changed:
			n.Current++
		default:
			tag, err := pool.Exec(ctx, `UPDATE kb.arch_items SET `+column+` = $3 WHERE id = $1 AND `+column+` = $2`, r.id, r.sealed, out)
			if err != nil {
				return fmt.Errorf("kb: reseal architecture news: %w", err)
			}
			if tag.RowsAffected() == 1 {
				n.Resealed++
			}
		}
	}
	return nil
}
