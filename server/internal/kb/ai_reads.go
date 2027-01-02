package kb

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// AICaller is who looked something up in the knowledge base.
type AICaller string

// The callers the counts tell apart. Background work searches before it
// writes, so counting it with the sessions would hide whether anyone reads.
const (
	CallerSession  AICaller = "session"
	CallerTerminal AICaller = "terminal"
	CallerMachine  AICaller = "machine"
	CallerOther    AICaller = "other"
)

// AICallerOf reads a caller's own word for itself; anything unknown is
// CallerOther.
func AICallerOf(name string) AICaller {
	switch c := AICaller(name); c {
	case CallerSession, CallerTerminal, CallerMachine:
		return c
	}
	return CallerOther
}

// aiReadDays is how long the counts of AI reads are kept.
const aiReadDays = 365

// CountAISearch counts one search of v and the documents it found.
func (s *Service) CountAISearch(ctx context.Context, v Viewer, caller AICaller, found []string) error {
	return s.countAI(ctx, v, func(tx pgx.Tx, today time.Time) error {
		empty := 0
		if len(found) == 0 {
			empty = 1
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO kb.ai_searches AS a (user_id, day, caller, searches, empty) VALUES ($1, $2, $3, 1, $4)
			ON CONFLICT (user_id, day, caller) DO UPDATE SET searches = a.searches + 1, empty = a.empty + excluded.empty`,
			v.UserID, today, string(caller), empty); err != nil {
			return fmt.Errorf("kb: count search: %w", err)
		}
		return countAIDocuments(ctx, tx, v, caller, today, found, 1, 0)
	})
}

// CountAIOpen counts one whole read of document id by v.
func (s *Service) CountAIOpen(ctx context.Context, v Viewer, caller AICaller, id string) error {
	return s.countAI(ctx, v, func(tx pgx.Tx, today time.Time) error {
		return countAIDocuments(ctx, tx, v, caller, today, []string{id}, 0, 1)
	})
}

func (s *Service) countAI(ctx context.Context, v Viewer, count func(tx pgx.Tx, today time.Time) error) error {
	return s.write(ctx, OpContent, func(tx pgx.Tx) error {
		if err := s.writer(ctx, tx, v); err != nil {
			return err
		}
		return count(tx, s.now().UTC().Truncate(day))
	})
}

// countAIDocuments adds to the day's counts of ids. Rows are written in id
// order, so two searches finding the same documents never deadlock; a
// document deleted since it was read is skipped.
func countAIDocuments(ctx context.Context, tx pgx.Tx, v Viewer, caller AICaller, today time.Time, ids []string, found, opened int) error {
	if len(ids) == 0 {
		return nil
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO kb.ai_reads AS a (document_id, user_id, day, caller, found, opened)
		SELECT d.id, $2, $3, $4, $5, $6 FROM kb.documents d WHERE d.id = ANY($1::uuid[]) ORDER BY d.id
		ON CONFLICT (document_id, user_id, day, caller) DO UPDATE SET found = a.found + excluded.found, opened = a.opened + excluded.opened`,
		ids, v.UserID, today, string(caller), found, opened); err != nil {
		return fmt.Errorf("kb: count reads: %w", err)
	}
	return nil
}

// purgeAIReads deletes the tenant's counts older than aiReadDays.
func purgeAIReads(ctx context.Context, tx pgx.Tx, tenantID string, now time.Time) error {
	before := now.UTC().Add(-aiReadDays * day).Truncate(day)
	for _, q := range []string{
		`DELETE FROM kb.ai_reads a USING public.users u WHERE a.user_id = u.id AND u.tenant_id = $1 AND a.day < $2`,
		`DELETE FROM kb.ai_searches a USING public.users u WHERE a.user_id = u.id AND u.tenant_id = $1 AND a.day < $2`,
	} {
		if _, err := tx.Exec(ctx, q, tenantID, before); err != nil {
			return fmt.Errorf("kb: purge read counts: %w", err)
		}
	}
	return nil
}
