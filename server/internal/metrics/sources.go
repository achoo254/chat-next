package metrics

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"app.local/server/internal/metrics/reader"
	"app.local/server/internal/metrics/sheet"
	"github.com/jackc/pgx/v5"
)

// Bounds of sources and templates.
const (
	MaxSourcesPerBoard    = 20
	MaxTemplatesPerSource = 20
	MaxRawItemsPage       = 100
	defaultRawItemsPage   = 50
)

// Source is a source of a board. Its config is shown by kind (Chat for a
// chat source); a webhook secret never leaves package metrics.
type Source struct {
	ID         int64
	BoardID    int64
	Kind       string
	Name       string
	Status     string
	Error      string
	Paused     bool
	LastItemAt *time.Time
	// Chat source only.
	ChatID       int64
	Filter       ChatFilter
	BackfillDays int
	// File source only: a new version is read as soon as it is uploaded.
	ReadOnNew bool
	// Webhook source only: the public id of its URL, and when the URL was
	// last changed (nil if never).
	WebhookID        string
	WebhookRotatedAt *time.Time
	// SilenceDays: the owner's own silence alert threshold (0: twice the
	// usual gap between items).
	SilenceDays int
}

// sourceRow is a source as stored, with what reading needs.
type sourceRow struct {
	Source
	ownerID      int64
	config       []byte
	readSeq      int64
	backfillFrom *time.Time
	reread       bool
	boardPaused  bool
}

func (r sourceRow) ref() SourceRef {
	return SourceRef{ID: r.ID, OwnerID: r.ownerID, Config: r.config, ChatID: r.ChatID, BackfillFrom: r.backfillFrom}
}

const sourceColumns = `s.id, s.board_id, s.kind, s.name, s.status, s.sync_error, s.paused, s.last_item_at, coalesce(s.chat_id, 0),
	s.config, s.read_seq, s.backfill_from, s.reread, b.paused, b.owner_id, coalesce(s.webhook_id, ''),
	coalesce(extract(epoch FROM s.silence_after), 0)::float8, s.webhook_rotated_at`

func scanSource(row pgx.Row) (sourceRow, error) {
	var r sourceRow
	var silence float64
	if err := row.Scan(&r.ID, &r.BoardID, &r.Kind, &r.Name, &r.Status, &r.Error, &r.Paused, &r.LastItemAt, &r.ChatID,
		&r.config, &r.readSeq, &r.backfillFrom, &r.reread, &r.boardPaused, &r.ownerID, &r.WebhookID, &silence, &r.WebhookRotatedAt); err != nil {
		return sourceRow{}, err
	}
	r.SilenceDays = int(silence / 86400)
	if r.Kind == "file" {
		var cfg fileConfig
		if err := json.Unmarshal(r.config, &cfg); err != nil {
			return sourceRow{}, fmt.Errorf("metrics: file source config: %w", err)
		}
		r.ReadOnNew = cfg.ReadOnNew
	}
	if r.Kind == "chat" {
		cfg, err := decodeChatConfig(r.config)
		if err != nil {
			return sourceRow{}, err
		}
		r.Filter, r.BackfillDays = cfg.Filter, cfg.BackfillDays
	}
	return r, nil
}

// ownedSource loads a source of owner inside q, locking its board for
// share (or update when lock is set) first, so every writer takes the
// board before the source.
func ownedSource(ctx context.Context, q querier, owner, sourceID int64, lock bool) (sourceRow, error) {
	if sourceID <= 0 {
		return sourceRow{}, ErrNotFound
	}
	mode := "FOR SHARE OF b"
	if lock {
		mode = "FOR UPDATE OF b"
	}
	r, err := scanSource(q.QueryRow(ctx, `
		SELECT `+sourceColumns+` FROM metrics.sources s JOIN metrics.boards b ON b.id = s.board_id
		WHERE s.id = $1 AND b.owner_id = $2 `+mode, sourceID, owner))
	if errors.Is(err, pgx.ErrNoRows) {
		return sourceRow{}, ErrNotFound
	}
	if err != nil {
		return sourceRow{}, fmt.Errorf("metrics: load source: %w", err)
	}
	return r, nil
}

// inSource runs fn in a transaction after ownedSource.
func (s *Service) inSource(ctx context.Context, owner, sourceID int64, lock bool, fn func(tx pgx.Tx, src sourceRow) error) error {
	if err := s.check(owner); err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		src, err := ownedSource(ctx, tx, owner, sourceID, lock)
		if err != nil {
			return err
		}
		return fn(tx, src)
	})
}

// ListSources returns the sources of a board of the owner, oldest first.
func (s *Service) ListSources(ctx context.Context, owner, boardID int64) ([]Source, error) {
	var out []Source
	err := s.inBoard(ctx, owner, boardID, false, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT `+sourceColumns+` FROM metrics.sources s JOIN metrics.boards b ON b.id = s.board_id
			WHERE s.board_id = $1 ORDER BY s.id`, boardID)
		if err != nil {
			return fmt.Errorf("metrics: list sources: %w", err)
		}
		list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (Source, error) {
			src, err := scanSource(r)
			return src.Source, err
		})
		if err != nil {
			return fmt.Errorf("metrics: list sources: %w", err)
		}
		out = list
		return nil
	})
	return out, err
}

// NewChatSource is a chat source to add to a board.
type NewChatSource struct {
	BoardID int64
	Name    string
	ChatID  int64
	Filter  ChatFilter
	// BackfillDays of history to read first (0: DefaultBackfillDays).
	BackfillDays int
}

// CreateChatSource adds a chat source to a board of the owner. The owner
// must be an active member of the chat; otherwise it is ErrNotFound.
func (s *Service) CreateChatSource(ctx context.Context, owner int64, in NewChatSource, opID string) (Source, error) {
	if err := s.check(owner); err != nil {
		return Source{}, err
	}
	name, err := cleanName(in.Name)
	if err != nil {
		return Source{}, err
	}
	filter, err := in.Filter.clean()
	if err != nil {
		return Source{}, err
	}
	days := in.BackfillDays
	if days == 0 {
		days = DefaultBackfillDays
	}
	if days < 1 || days > MaxBackfillDays {
		return Source{}, invalid(fmt.Sprintf("read 1 to %d days of history", MaxBackfillDays))
	}
	if in.ChatID <= 0 {
		return Source{}, ErrNotFound
	}
	config, err := json.Marshal(chatConfig{Filter: filter, BackfillDays: days})
	if err != nil {
		return Source{}, fmt.Errorf("metrics: chat source config: %w", err)
	}
	req := struct {
		Board  int64      `json:"board"`
		Name   string     `json:"name"`
		Chat   int64      `json:"chat"`
		Filter ChatFilter `json:"filter"`
		Days   int        `json:"days"`
	}{in.BoardID, name, in.ChatID, filter, days}
	var out Source
	err = s.inBoard(ctx, owner, in.BoardID, true, func(tx pgx.Tx) error {
		out, err = once(ctx, tx, owner, opID, "create_source", req, func() (Source, error) {
			var n int
			if err := tx.QueryRow(ctx, `SELECT count(*) FROM metrics.sources WHERE board_id = $1`, in.BoardID).Scan(&n); err != nil {
				return Source{}, fmt.Errorf("metrics: count sources: %w", err)
			}
			if n >= MaxSourcesPerBoard {
				return Source{}, ErrLimit
			}
			if _, err := chatMember(ctx, tx, owner, in.ChatID); errors.Is(err, ErrSourceUnavailable) {
				return Source{}, ErrNotFound
			} else if err != nil {
				return Source{}, err
			}
			from := s.now().Add(-time.Duration(days) * 24 * time.Hour)
			start, err := firstSeqFrom(ctx, tx, in.ChatID, from)
			if err != nil {
				return Source{}, err
			}
			src := Source{BoardID: in.BoardID, Kind: "chat", Name: name, ChatID: in.ChatID, Filter: filter, BackfillDays: days}
			if err := tx.QueryRow(ctx, `
				INSERT INTO metrics.sources (board_id, kind, name, config, chat_id, read_seq, backfill_from)
				VALUES ($1, 'chat', $2, $3, $4, $5, $6) RETURNING id, status, sync_error, paused`,
				in.BoardID, name, config, in.ChatID, start, from).Scan(&src.ID, &src.Status, &src.Error, &src.Paused); err != nil {
				return Source{}, fmt.Errorf("metrics: create source: %w", err)
			}
			return src, nil
		})
		return err
	})
	if err != nil {
		return Source{}, err
	}
	s.Kick()
	return out, nil
}

// TemplateInfo is a stored template. Kind is text, sheet or keys;
// Template lists its fields whatever the kind (a sheet field's anchor is
// its column header or cell and its block the sheet; a key's anchor is the
// key).
type TemplateInfo struct {
	ID        int64
	SourceID  int64
	Kind      string
	Version   int32
	Template  reader.Template
	CreatedAt time.Time
	// Sheet is the spec of a sheet template (nil for other kinds).
	Sheet *sheet.Template
}

// templateFields returns the fields of a stored template of kind.
func templateFields(kind string, spec []byte) (reader.Template, error) {
	switch kind {
	case "sheet":
		var t sheet.Template
		if err := json.Unmarshal(spec, &t); err != nil {
			return reader.Template{}, err
		}
		var out reader.Template
		for _, c := range t.Cells {
			out.Fields = append(out.Fields, reader.Field{Key: c.Key, Anchor: c.Cell, Block: c.Sheet, Unit: c.Unit, Required: true})
		}
		for _, tb := range t.Tables {
			for _, c := range tb.Columns {
				out.Fields = append(out.Fields, reader.Field{Key: c.Key, Anchor: c.Header, Block: tb.Sheet, Unit: c.Unit, Required: true})
			}
		}
		return out, nil
	case "keys":
		var t keysTemplate
		if err := json.Unmarshal(spec, &t); err != nil {
			return reader.Template{}, err
		}
		var out reader.Template
		for _, f := range t.Fields {
			out.Fields = append(out.Fields, reader.Field{Key: f.Key, Anchor: f.Key, Unit: f.Unit, Required: true})
		}
		return out, nil
	default:
		var t reader.Template
		err := json.Unmarshal(spec, &t)
		return t, err
	}
}

// scanTemplate reads id, source_id, kind, version, spec, created_at.
func scanTemplate(r pgx.CollectableRow) (TemplateInfo, error) {
	var t TemplateInfo
	var spec []byte
	if err := r.Scan(&t.ID, &t.SourceID, &t.Kind, &t.Version, &spec, &t.CreatedAt); err != nil {
		return t, err
	}
	tpl, err := templateFields(t.Kind, spec)
	if err != nil {
		return t, fmt.Errorf("template %d: %w", t.ID, err)
	}
	t.Template = tpl
	if t.Kind == "sheet" {
		var sheetSpec sheet.Template
		if err := json.Unmarshal(spec, &sheetSpec); err != nil {
			return t, fmt.Errorf("template %d: %w", t.ID, err)
		}
		t.Sheet = &sheetSpec
	}
	return t, nil
}

// ListTemplates returns the templates of a source of the owner.
func (s *Service) ListTemplates(ctx context.Context, owner, sourceID int64) ([]TemplateInfo, error) {
	var out []TemplateInfo
	err := s.inSource(ctx, owner, sourceID, false, func(tx pgx.Tx, _ sourceRow) error {
		rows, err := tx.Query(ctx, `SELECT id, source_id, kind, version, spec, created_at FROM metrics.templates WHERE source_id = $1 ORDER BY id`, sourceID)
		if err != nil {
			return fmt.Errorf("metrics: list templates: %w", err)
		}
		out, err = pgx.CollectRows(rows, scanTemplate)
		if err != nil {
			return fmt.Errorf("metrics: list templates: %w", err)
		}
		return nil
	})
	return out, err
}

// sampleItem returns the message seq of a chat source as the source reads
// it: ErrNotFound when the source does not read it (gone, deleted, not
// visible to the owner, or dropped by the filter).
func (s *Service) sampleItem(ctx context.Context, q querier, src sourceRow, seq int64) (Item, error) {
	adapter, ok := s.adapters[src.Kind]
	if !ok || src.Kind != "chat" {
		return Item{}, invalid("templates are learned from chat messages only")
	}
	items, err := adapter.Lookup(ctx, q, src.ref(), []string{chatRef(src.ChatID, seq)})
	if errors.Is(err, ErrSourceUnavailable) {
		return Item{}, ErrNotFound
	}
	if err != nil {
		return Item{}, err
	}
	if len(items) != 1 || items[0].Deleted {
		return Item{}, ErrNotFound
	}
	return items[0], nil
}

func markError(err error) error {
	if errors.Is(err, reader.ErrMark) {
		return fmt.Errorf("%w: %w", ErrInvalid, err)
	}
	return err
}

// CreateTemplate learns a text template from message seq of a chat source
// and the marks on it, then asks the source to read its messages again.
func (s *Service) CreateTemplate(ctx context.Context, owner, sourceID, seq int64, marks []reader.Mark, opID string) (TemplateInfo, error) {
	req := struct {
		Source int64         `json:"source"`
		Seq    int64         `json:"seq"`
		Marks  []reader.Mark `json:"marks"`
	}{sourceID, seq, marks}
	var out TemplateInfo
	err := s.inSource(ctx, owner, sourceID, true, func(tx pgx.Tx, src sourceRow) error {
		var err error
		out, err = once(ctx, tx, owner, opID, "create_template", req, func() (TemplateInfo, error) {
			var n int
			if err := tx.QueryRow(ctx, `SELECT count(*) FROM metrics.templates WHERE source_id = $1`, sourceID).Scan(&n); err != nil {
				return TemplateInfo{}, fmt.Errorf("metrics: count templates: %w", err)
			}
			if n >= MaxTemplatesPerSource {
				return TemplateInfo{}, ErrLimit
			}
			item, err := s.sampleItem(ctx, tx, src, seq)
			if err != nil {
				return TemplateInfo{}, err
			}
			tpl, err := reader.Learn(item.Text, marks)
			if err != nil {
				return TemplateInfo{}, markError(err)
			}
			spec, err := json.Marshal(tpl)
			if err != nil {
				return TemplateInfo{}, fmt.Errorf("metrics: template spec: %w", err)
			}
			t := TemplateInfo{SourceID: sourceID, Kind: "text", Template: tpl}
			if err := tx.QueryRow(ctx, `
				INSERT INTO metrics.templates (source_id, kind, spec, created_from_item)
				VALUES ($1, 'text', $2, (SELECT id FROM metrics.raw_items WHERE source_id = $1 AND external_ref = $3))
				RETURNING id, version, created_at`, sourceID, spec, item.Ref).Scan(&t.ID, &t.Version, &t.CreatedAt); err != nil {
				return TemplateInfo{}, fmt.Errorf("metrics: create template: %w", err)
			}
			if _, err := tx.Exec(ctx, `UPDATE metrics.sources SET reread = true WHERE id = $1`, sourceID); err != nil {
				return TemplateInfo{}, fmt.Errorf("metrics: ask to read again: %w", err)
			}
			return t, nil
		})
		return err
	})
	if err != nil {
		return TemplateInfo{}, err
	}
	s.Kick()
	return out, nil
}

// Preview reads message seq of a source with a stored template of it
// (templateID) or with marks on that very message; nothing is written.
func (s *Service) Preview(ctx context.Context, owner, sourceID, seq, templateID int64, marks []reader.Mark) (reader.Result, error) {
	if (templateID > 0) == (len(marks) > 0) {
		return reader.Result{}, invalid("give a template or marks")
	}
	var out reader.Result
	err := s.inSource(ctx, owner, sourceID, false, func(tx pgx.Tx, src sourceRow) error {
		item, err := s.sampleItem(ctx, tx, src, seq)
		if err != nil {
			return err
		}
		var tpl reader.Template
		if templateID > 0 {
			var spec []byte
			err := tx.QueryRow(ctx, `SELECT spec FROM metrics.templates WHERE id = $1 AND source_id = $2 AND kind = 'text'`, templateID, sourceID).Scan(&spec)
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrNotFound
			}
			if err != nil {
				return fmt.Errorf("metrics: load template: %w", err)
			}
			if err := json.Unmarshal(spec, &tpl); err != nil {
				return fmt.Errorf("metrics: template spec: %w", err)
			}
		} else if tpl, err = reader.Learn(item.Text, marks); err != nil {
			return markError(err)
		}
		out = tpl.Read(item.Text, item.At.In(saigon))
		return nil
	})
	return out, err
}

// RawItem is what a source received, by reference only.
type RawItem struct {
	ID            int64
	ChatID, Seq   int64
	ReceivedAt    time.Time
	Status        string
	Error         string
	Missing       []string
	OriginDeleted bool
	Points        int32
}

// rawStatuses are the statuses ListRawItems filters on.
var rawStatuses = map[string]bool{"read": true, "unmatched": true, "ignored": true, "duplicate": true}

// ListRawItems returns the items of a source of the owner, newest first,
// with status (or every status when empty), before beforeID (0: from the
// newest), at most limit (0: 50); more reports a further page.
func (s *Service) ListRawItems(ctx context.Context, owner, sourceID int64, status string, limit int, beforeID int64) ([]RawItem, bool, error) {
	if status != "" && !rawStatuses[status] {
		return nil, false, invalid("unknown status")
	}
	if limit == 0 {
		limit = defaultRawItemsPage
	}
	if limit < 1 || limit > MaxRawItemsPage {
		return nil, false, invalid(fmt.Sprintf("list 1 to %d items", MaxRawItemsPage))
	}
	if beforeID <= 0 {
		beforeID = 1<<53 - 1
	}
	var out []RawItem
	err := s.inSource(ctx, owner, sourceID, false, func(tx pgx.Tx, _ sourceRow) error {
		rows, err := tx.Query(ctx, `
			SELECT r.id, coalesce(r.chat_id, 0), coalesce(r.seq, 0), r.received_at, r.status, r.error, r.missing_anchors,
				r.origin_deleted_at IS NOT NULL, (SELECT count(*) FROM metrics.points p WHERE p.raw_item_id = r.id)::int
			FROM metrics.raw_items r
			WHERE r.source_id = $1 AND r.id < $2 AND ($3 = '' OR r.status = $3)
			ORDER BY r.id DESC LIMIT $4`, sourceID, beforeID, status, limit+1)
		if err != nil {
			return fmt.Errorf("metrics: list raw items: %w", err)
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (RawItem, error) {
			var it RawItem
			err := r.Scan(&it.ID, &it.ChatID, &it.Seq, &it.ReceivedAt, &it.Status, &it.Error, &it.Missing, &it.OriginDeleted, &it.Points)
			return it, err
		})
		if err != nil {
			return fmt.Errorf("metrics: list raw items: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, false, err
	}
	more := len(out) > limit
	if more {
		out = out[:limit]
	}
	return out, more, nil
}
