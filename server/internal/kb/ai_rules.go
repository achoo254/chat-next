package kb

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// The user's AI rules (ADR 0047): the instruction files the user keeps for
// their AI tools, such as Claude Code's ~/.claude/rules/*.md, the same on
// every machine. Each machine running tunelo reads them all (ListAIRules),
// sends back a file the user added, changed or removed there (PutAIRule)
// and writes the others into its own folder. Unlike the memory, no AI tidies
// them: a rule is the user's text and changes only when a file changes.

// MaxAIRules is how many rules (not counting removed ones) a user keeps.
const MaxAIRules = 200

// MaxAIRuleBytes is the longest rule.
const MaxAIRuleBytes = 64 * 1024

// ErrRuleChanged refuses a change of a rule another machine changed since
// it was read: read the rules again.
var ErrRuleChanged = errors.New("kb: the rule changed since it was read; nothing was changed: read the rules again")

var aiRuleName = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,76}\.md$`)

// AIRule is one rule file. A removed rule has Deleted and no Body.
type AIRule struct {
	Name      string    `json:"name"`
	Body      string    `json:"body,omitempty"`
	Version   int       `json:"version"`
	Deleted   bool      `json:"deleted,omitempty"`
	UpdatedBy string    `json:"updated_by"`
	UpdatedAt time.Time `json:"updated_at"`
}

// AIRulePut is one machine's change of one rule.
type AIRulePut struct {
	// Machine is the machine that made the change (as the memory sync names it).
	Machine string
	Name    string
	// Body is the rule's new text; unused when Delete.
	Body   string
	Delete bool
	// BaseVersion is the version the machine read; 0 for a rule it never saw.
	BaseVersion int
}

func (p *AIRulePut) check() error {
	sc := MemoryScope{Machine: p.Machine}
	if p.Machine == "" {
		return invalid("machine is required")
	}
	if err := sc.validate(); err != nil {
		return err
	}
	p.Machine = sc.Machine
	if !aiRuleName.MatchString(p.Name) {
		return invalid("name must be a lower-case file name ending in .md, at most 80 characters")
	}
	if p.BaseVersion < 0 {
		return invalid("base_version must be 0 or more")
	}
	if p.Delete {
		p.Body = ""
		return nil
	}
	if p.Body == "" || len(p.Body) > MaxAIRuleBytes || !utf8.ValidString(p.Body) {
		return invalid("body must be 1 to %d bytes of UTF-8", MaxAIRuleBytes)
	}
	return refuseSecrets(p.Body)
}

// ListAIRules returns every rule of v, removed ones included, by name.
func (s *Service) ListAIRules(ctx context.Context, v Viewer) ([]AIRule, error) {
	if v.guest() {
		return nil, ErrForbidden
	}
	out := []AIRule{}
	err := s.read(ctx, v, func(tx pgx.Tx, sc scope) error {
		rows, err := tx.Query(ctx, `SELECT name, CASE WHEN deleted THEN '' ELSE body END, version, deleted, updated_by, updated_at
			FROM kb.ai_rules WHERE owner_id = $1 ORDER BY name`, sc.viewer)
		if err != nil {
			return fmt.Errorf("kb: ai rules: %w", err)
		}
		out, err = pgx.CollectRows(rows, pgx.RowToStructByPos[AIRule])
		if err != nil {
			return fmt.Errorf("kb: ai rules: %w", err)
		}
		return nil
	})
	if out == nil {
		out = []AIRule{}
	}
	return out, err
}

// PutAIRule adds, changes or removes one rule of v, once per opID. The
// rule must still be at p.BaseVersion (0: none, or none the machine saw),
// else ErrRuleChanged. Removing a rule there is none of is no change; so is
// writing the text it already has.
func (s *Service) PutAIRule(ctx context.Context, v Viewer, p AIRulePut, opID string) (AIRule, error) {
	if v.guest() {
		return AIRule{}, ErrForbidden
	}
	if err := p.check(); err != nil {
		return AIRule{}, err
	}
	return writeOnce(ctx, s, v, opID, "put_ai_rule", p, func(tx pgx.Tx) (AIRule, error) {
		var cur AIRule
		var body string
		err := tx.QueryRow(ctx, `SELECT name, body, version, deleted, updated_by, updated_at FROM kb.ai_rules
			WHERE owner_id = $1 AND name = $2 FOR UPDATE`, v.UserID, p.Name).Scan(&cur.Name, &body, &cur.Version, &cur.Deleted, &cur.UpdatedBy, &cur.UpdatedAt)
		exists := err == nil
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return AIRule{}, fmt.Errorf("kb: ai rule: %w", err)
		}
		if !exists {
			if p.Delete {
				return AIRule{Name: p.Name, Deleted: true}, nil
			}
			if p.BaseVersion != 0 {
				return AIRule{}, ErrRuleChanged
			}
		} else {
			// A machine that never saw a removed rule may add it again.
			if p.BaseVersion != cur.Version && (p.BaseVersion != 0 || !cur.Deleted) {
				return AIRule{}, ErrRuleChanged
			}
			if p.Delete && cur.Deleted {
				return cur, nil
			}
			if !p.Delete && !cur.Deleted && body == p.Body {
				cur.Body = body
				return cur, nil
			}
		}
		if !p.Delete && (!exists || cur.Deleted) {
			var n int
			if err := tx.QueryRow(ctx, `SELECT count(*) FROM kb.ai_rules WHERE owner_id = $1 AND NOT deleted`, v.UserID).Scan(&n); err != nil {
				return AIRule{}, fmt.Errorf("kb: ai rules: %w", err)
			}
			if n >= MaxAIRules {
				return AIRule{}, invalid("at most %d rules", MaxAIRules)
			}
		}
		now := s.now()
		next := AIRule{Name: p.Name, Body: p.Body, Version: cur.Version + 1, Deleted: p.Delete, UpdatedBy: p.Machine, UpdatedAt: now}
		if exists {
			// A removed rule keeps its last text, so the row still says what it was.
			_, err = tx.Exec(ctx, `UPDATE kb.ai_rules SET body = CASE WHEN $3 THEN body ELSE $4 END, version = $5, deleted = $3,
				updated_by = $6, updated_at = $7 WHERE owner_id = $1 AND name = $2`, v.UserID, p.Name, p.Delete, p.Body, next.Version, p.Machine, now)
		} else {
			_, err = tx.Exec(ctx, `INSERT INTO kb.ai_rules (owner_id, name, body, version, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5, $6)`,
				v.UserID, p.Name, p.Body, next.Version, p.Machine, now)
		}
		if err != nil {
			return AIRule{}, fmt.Errorf("kb: ai rule: %w", err)
		}
		return next, nil
	})
}
