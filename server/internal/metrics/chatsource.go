package metrics

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"golang.org/x/text/unicode/norm"
)

// Chat filter modes.
const (
	FilterBots    = "bots"
	FilterSenders = "senders"
	FilterKeyword = "keyword"
)

// Bounds of a chat source.
const (
	DefaultBackfillDays = 90
	MaxBackfillDays     = 365
	maxFilterSenders    = 20
	maxKeywordRunes     = 80
)

// ChatFilter says which messages of the chat a source reads: those of bots
// (the default; a bot of Chat, or a bot of the other app for a chat the
// bridge syncs), of the senders listed, or holding the keyword. A message
// the filter drops is never an item: it leaves no reference and no value.
type ChatFilter struct {
	Mode      string  `json:"mode"`
	SenderIDs []int64 `json:"sender_ids,omitempty"`
	Keyword   string  `json:"keyword,omitempty"`
}

// chatConfig is sources.config of a chat source.
type chatConfig struct {
	Filter       ChatFilter `json:"filter"`
	BackfillDays int        `json:"backfill_days"`
}

// clean checks and normalises a filter.
func (f ChatFilter) clean() (ChatFilter, error) {
	switch f.Mode {
	case "", FilterBots:
		return ChatFilter{Mode: FilterBots}, nil
	case FilterSenders:
		if len(f.SenderIDs) == 0 || len(f.SenderIDs) > maxFilterSenders {
			return ChatFilter{}, invalid(fmt.Sprintf("list 1 to %d senders", maxFilterSenders))
		}
		ids := slices.Clone(f.SenderIDs)
		slices.Sort(ids)
		ids = slices.Compact(ids)
		if ids[0] <= 0 {
			return ChatFilter{}, invalid("sender ids must be positive")
		}
		return ChatFilter{Mode: FilterSenders, SenderIDs: ids}, nil
	case FilterKeyword:
		k := strings.TrimSpace(f.Keyword)
		if n := utf8.RuneCountInString(k); n == 0 || n > maxKeywordRunes || !utf8.ValidString(k) {
			return ChatFilter{}, invalid(fmt.Sprintf("the keyword must be 1 to %d characters", maxKeywordRunes))
		}
		return ChatFilter{Mode: FilterKeyword, Keyword: k}, nil
	default:
		return ChatFilter{}, invalid("unknown filter mode")
	}
}

// passes reports whether a message of sender (a bot or not) with text goes
// through the filter.
func (f ChatFilter) passes(sender int64, bot bool, text string) bool {
	switch f.Mode {
	case FilterSenders:
		return slices.Contains(f.SenderIDs, sender)
	case FilterKeyword:
		fold := func(s string) string { return norm.NFC.String(strings.ToLower(s)) }
		return strings.Contains(fold(text), fold(f.Keyword))
	default:
		return bot
	}
}

// chatAdapter reads a chat of Chat (native, or synced from another app by
// the bridge) as its owner sees it.
type chatAdapter struct{}

func (chatAdapter) Kind() string { return "chat" }

func chatRef(chatID, seq int64) string {
	return strconv.FormatInt(chatID, 10) + ":" + strconv.FormatInt(seq, 10)
}

// member returns the first message seq owner may see in chatID, or
// ErrSourceUnavailable when they are not an active member of a live chat.
func chatMember(ctx context.Context, q querier, owner, chatID int64) (int64, error) {
	var visibleFrom int64
	err := q.QueryRow(ctx, `
		SELECT m.visible_from_seq FROM chat_members m JOIN chats c ON c.id = m.chat_id
		WHERE m.chat_id = $1 AND m.user_id = $2 AND m.left_at IS NULL AND m.banned_at IS NULL AND c.deleted_at IS NULL`,
		chatID, owner).Scan(&visibleFrom)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, ErrSourceUnavailable
	}
	if err != nil {
		return 0, fmt.Errorf("metrics: chat membership: %w", err)
	}
	return visibleFrom, nil
}

func decodeChatConfig(raw []byte) (chatConfig, error) {
	var cfg chatConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return chatConfig{}, fmt.Errorf("metrics: chat source config: %w", err)
	}
	if cfg.Filter.Mode == "" {
		cfg.Filter.Mode = FilterBots
	}
	return cfg, nil
}

// messageColumns read a message with whether its sender is a bot.
const messageColumns = `m.seq, m.date, m.text, m.edit_version, m.deleted_at IS NOT NULL, m.from_id,
	u.is_bot OR EXISTS (SELECT 1 FROM external_users x WHERE x.user_id = m.from_id AND x.is_bot)`

// scanItems turns message rows into the items the filter lets through; it
// returns the highest seq seen, filtered or not.
func scanItems(rows pgx.Rows, chatID int64, filter ChatFilter) ([]Item, int64, int, error) {
	defer rows.Close()
	var items []Item
	var last int64
	n := 0
	for rows.Next() {
		var it Item
		var from int64
		var bot bool
		if err := rows.Scan(&it.Seq, &it.At, &it.Text, &it.EditVersion, &it.Deleted, &from, &bot); err != nil {
			return nil, 0, 0, fmt.Errorf("metrics: read messages: %w", err)
		}
		n++
		last = max(last, it.Seq)
		// A deleted message has no text left; Fetch never returns one, and
		// Lookup only asks for messages that passed the filter before.
		if !it.Deleted && !filter.passes(from, bot, it.Text) {
			continue
		}
		if it.Deleted {
			it.Text = ""
		}
		it.ChatID, it.Ref = chatID, chatRef(chatID, it.Seq)
		items = append(items, it)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, 0, fmt.Errorf("metrics: read messages: %w", err)
	}
	return items, last, n, nil
}

func (chatAdapter) Fetch(ctx context.Context, q querier, src SourceRef, since int64, limit int) (Batch, error) {
	cfg, err := decodeChatConfig(src.Config)
	if err != nil {
		return Batch{}, err
	}
	visibleFrom, err := chatMember(ctx, q, src.OwnerID, src.ChatID)
	if err != nil {
		return Batch{}, err
	}
	from := time.Time{}
	if src.BackfillFrom != nil {
		from = *src.BackfillFrom
	}
	rows, err := q.Query(ctx, `
		SELECT `+messageColumns+` FROM messages m JOIN users u ON u.id = m.from_id
		WHERE m.chat_id = $1 AND m.seq > $2 AND m.seq >= $3 AND m.date >= $4 AND m.deleted_at IS NULL
		ORDER BY m.seq LIMIT $5`, src.ChatID, since, visibleFrom, from, limit)
	if err != nil {
		return Batch{}, fmt.Errorf("metrics: read messages: %w", err)
	}
	items, last, n, err := scanItems(rows, src.ChatID, cfg.Filter)
	if err != nil {
		return Batch{}, err
	}
	return Batch{Items: items, Next: max(since, last), More: n == limit}, nil
}

func (chatAdapter) Lookup(ctx context.Context, q querier, src SourceRef, refs []string) ([]Item, error) {
	cfg, err := decodeChatConfig(src.Config)
	if err != nil {
		return nil, err
	}
	visibleFrom, err := chatMember(ctx, q, src.OwnerID, src.ChatID)
	if err != nil {
		return nil, err
	}
	seqs := make([]int64, 0, len(refs))
	prefix := strconv.FormatInt(src.ChatID, 10) + ":"
	for _, ref := range refs {
		rest, ok := strings.CutPrefix(ref, prefix)
		if !ok {
			continue
		}
		if seq, err := strconv.ParseInt(rest, 10, 64); err == nil && seq >= visibleFrom {
			seqs = append(seqs, seq)
		}
	}
	if len(seqs) == 0 {
		return nil, nil
	}
	rows, err := q.Query(ctx, `
		SELECT `+messageColumns+` FROM messages m JOIN users u ON u.id = m.from_id
		WHERE m.chat_id = $1 AND m.seq = ANY($2) ORDER BY m.seq`, src.ChatID, seqs)
	if err != nil {
		return nil, fmt.Errorf("metrics: read messages: %w", err)
	}
	items, _, _, err := scanItems(rows, src.ChatID, cfg.Filter)
	return items, err
}

// firstSeqFrom is the cursor a new chat source starts at: the last message
// before from, so the first Fetch begins at the backfill window.
func firstSeqFrom(ctx context.Context, q querier, chatID int64, from time.Time) (int64, error) {
	var seq int64
	if err := q.QueryRow(ctx, `SELECT coalesce(max(seq), 0) FROM messages WHERE chat_id = $1 AND date < $2`, chatID, from).Scan(&seq); err != nil {
		return 0, fmt.Errorf("metrics: backfill start: %w", err)
	}
	return seq, nil
}
