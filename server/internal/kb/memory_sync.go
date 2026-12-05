package kb

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

// The machines syncing the memory (ADR 0040). Each machine running tunelo
// for the user reads every memory topic (ReviewMemoryForAI with every
// scope), writes them as the memory files of its AI tools, and sends what
// those tools wrote on their own back as remembered facts. It says here
// what it did last (ReportMemorySync), so the user sees every machine on
// the Knowledge «Nguồn dữ liệu» page. One machine at a time holds the
// tidy-up lease: only that one asks its AI to merge, rewrite and drop
// facts (ApplyMemoryReview), so two machines never tidy the same topics.

// MemorySyncLeaseTTL is how long a machine holds the tidy-up lease after
// it last asked for it.
const MemorySyncLeaseTTL = 30 * time.Minute

// The stages a machine reports.
const (
	SyncSeen        = "seen"
	SyncHarvest     = "harvest"
	SyncRender      = "render"
	SyncConsolidate = "consolidate"
)

var (
	syncToolPattern  = regexp.MustCompile(`^[a-z][a-z0-9-]{0,23}$`)
	syncErrorPattern = regexp.MustCompile(`^[a-z_]{1,48}$`)
)

// MemorySyncReport is what one machine did in one stage.
type MemorySyncReport struct {
	Machine string `json:"machine"`
	// Tools are the AI tools the machine syncs (claude, codex, antigravity).
	Tools []string `json:"tools,omitempty"`
	Stage string   `json:"stage"`
	// Count is the facts sent (harvest), topics written (render) or
	// changes made (consolidate).
	Count int `json:"count"`
	// Error is a short code when the stage failed; "" when it went well.
	Error string `json:"error,omitempty"`
	// WantLease asks for the tidy-up lease (or to keep it).
	WantLease bool `json:"want_lease,omitempty"`
}

// MemorySyncAnswer says whether the machine holds the tidy-up lease, and
// until when.
type MemorySyncAnswer struct {
	Lease      bool      `json:"lease"`
	LeaseUntil time.Time `json:"lease_until,omitzero"`
}

// MemorySyncMachine is one machine as the user sees it.
type MemorySyncMachine struct {
	Machine        string     `json:"machine"`
	Tools          []string   `json:"tools"`
	HarvestedAt    *time.Time `json:"harvested_at,omitempty"`
	Harvested      int        `json:"harvested"`
	RenderedAt     *time.Time `json:"rendered_at,omitempty"`
	Rendered       int        `json:"rendered"`
	ConsolidatedAt *time.Time `json:"consolidated_at,omitempty"`
	Changes        int        `json:"changes"`
	Error          string     `json:"error,omitempty"`
	SeenAt         time.Time  `json:"seen_at"`
	Lease          bool       `json:"lease"`
}

func (r *MemorySyncReport) check() error {
	sc := MemoryScope{Machine: r.Machine}
	if r.Machine == "" {
		return invalid("machine is required")
	}
	if err := sc.validate(); err != nil {
		return err
	}
	r.Machine = sc.Machine
	if len(r.Tools) > 8 {
		return invalid("at most 8 tools")
	}
	for _, t := range r.Tools {
		if !syncToolPattern.MatchString(t) {
			return invalid("a tool is a short lower-case name")
		}
	}
	slices.Sort(r.Tools)
	r.Tools = slices.Compact(r.Tools)
	if !slices.Contains([]string{SyncSeen, SyncHarvest, SyncRender, SyncConsolidate}, r.Stage) {
		return invalid("stage must be seen, harvest, render or consolidate")
	}
	if r.Count < 0 || r.Count > 1_000_000 {
		return invalid("count must be 0 to 1000000")
	}
	if r.Error != "" && !syncErrorPattern.MatchString(r.Error) {
		return invalid("error must be a short code of lower-case letters and _")
	}
	return nil
}

// ReportMemorySync records what one of v's machines did and, when it asks,
// gives it the tidy-up lease if no other machine holds a live one.
func (s *Service) ReportMemorySync(ctx context.Context, v Viewer, r MemorySyncReport) (MemorySyncAnswer, error) {
	if v.guest() {
		return MemorySyncAnswer{}, ErrForbidden
	}
	if err := r.check(); err != nil {
		return MemorySyncAnswer{}, err
	}
	var out MemorySyncAnswer
	err := s.write(ctx, OpContent, func(tx pgx.Tx) error {
		if err := s.writer(ctx, tx, v); err != nil {
			return err
		}
		now := s.now()
		var errCode *string
		if r.Error != "" {
			errCode = &r.Error
		}
		tools := r.Tools
		if tools == nil {
			tools = []string{}
		}
		if _, err := tx.Exec(ctx, `INSERT INTO kb.memory_sync_machines AS m (user_id, machine, tools, seen_at) VALUES ($1, $2, $3, $4)
			ON CONFLICT (user_id, machine) DO UPDATE SET seen_at = $4, tools = CASE WHEN cardinality($3::text[]) > 0 THEN $3 ELSE m.tools END`,
			v.UserID, r.Machine, tools, now); err != nil {
			return fmt.Errorf("kb: memory sync: %w", err)
		}
		var stage string
		switch r.Stage {
		case SyncHarvest:
			stage = `harvested_at = $3, harvested = $4`
		case SyncRender:
			stage = `rendered_at = $3, rendered = $4`
		case SyncConsolidate:
			stage = `consolidated_at = $3, changes = $4`
		}
		if stage != "" {
			if _, err := tx.Exec(ctx, `UPDATE kb.memory_sync_machines SET `+stage+`, error = $5 WHERE user_id = $1 AND machine = $2`,
				v.UserID, r.Machine, now, r.Count, errCode); err != nil {
				return fmt.Errorf("kb: memory sync: %w", err)
			}
		} else if errCode != nil {
			if _, err := tx.Exec(ctx, `UPDATE kb.memory_sync_machines SET error = $3 WHERE user_id = $1 AND machine = $2`,
				v.UserID, r.Machine, errCode); err != nil {
				return fmt.Errorf("kb: memory sync: %w", err)
			}
		}
		if !r.WantLease {
			return nil
		}
		until := now.Add(MemorySyncLeaseTTL)
		var holder string
		var held time.Time
		err := tx.QueryRow(ctx, `INSERT INTO kb.memory_sync_lease AS l (user_id, machine, until) VALUES ($1, $2, $3)
			ON CONFLICT (user_id) DO UPDATE SET machine = $2, until = $3 WHERE l.machine = $2 OR l.until <= $4
			RETURNING machine, until`, v.UserID, r.Machine, until, now).Scan(&holder, &held)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("kb: memory sync lease: %w", err)
		}
		out = MemorySyncAnswer{Lease: holder == r.Machine, LeaseUntil: held}
		return nil
	})
	return out, err
}

// MemorySyncMachines lists v's machines that sync the memory, the last
// seen first.
func (s *Service) MemorySyncMachines(ctx context.Context, v Viewer) ([]MemorySyncMachine, error) {
	if v.guest() {
		return nil, ErrForbidden
	}
	out := []MemorySyncMachine{}
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		rows, err := tx.Query(ctx, `SELECT m.machine, m.tools, m.harvested_at, m.harvested, m.rendered_at, m.rendered, m.consolidated_at,
				m.changes, coalesce(m.error, ''), m.seen_at, coalesce(l.machine = m.machine AND l.until > $2, false)
			FROM kb.memory_sync_machines m LEFT JOIN kb.memory_sync_lease l ON l.user_id = m.user_id
			WHERE m.user_id = $1 ORDER BY m.seen_at DESC, m.machine`, sc.viewer, s.now())
		if err != nil {
			return fmt.Errorf("kb: memory sync machines: %w", err)
		}
		out, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (MemorySyncMachine, error) {
			var m MemorySyncMachine
			err := r.Scan(&m.Machine, &m.Tools, &m.HarvestedAt, &m.Harvested, &m.RenderedAt, &m.Rendered, &m.ConsolidatedAt,
				&m.Changes, &m.Error, &m.SeenAt, &m.Lease)
			return m, err
		})
		if err != nil {
			return fmt.Errorf("kb: memory sync machines: %w", err)
		}
		return nil
	})
	return out, err
}
