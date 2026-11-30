package replyassist

import (
	"context"
	"fmt"

	appv1 "app.local/server/gen/app/v1"
	"github.com/jackc/pgx/v5"
)

// Candidate bounds.
const (
	maxCandidates  = 20
	maxSuggestions = 50
)

// candidateFilter: u is a person of one of owner's ($1) Telegram or Zalo
// bridge accounts, no bot, without a profile of owner.
const candidateFilter = `
	a.owner_id = $1 AND a.source IN ('telegram', 'zalo') AND u.deleted_at IS NULL AND NOT u.is_bot
	AND NOT EXISTS (SELECT 1 FROM contact_profiles p WHERE p.owner_id = $1 AND p.user_id = u.id)`

// ListContactCandidates lists the people who wrote the most in owner's
// Telegram and Zalo chats in the last 30 days and have no profile yet.
// Only messages owner can see, in chats they are in and did not hide from
// AI, are counted: a machine guesses the roles of these people.
func (s *Service) ListContactCandidates(ctx context.Context, owner int64) ([]*appv1.ContactCandidate, error) {
	// Messages are counted per sender first, so the person checks below run
	// once per sender instead of once per message.
	rows, err := s.pool.Query(ctx, `
		WITH counts AS (
			SELECT x.account_id, msg.from_id, count(*) AS n
			FROM external_accounts a
			JOIN external_chats x ON x.account_id = a.id
			JOIN chat_members cm ON cm.chat_id = x.chat_id AND cm.user_id = a.owner_id AND cm.left_at IS NULL AND NOT cm.hidden_from_ai
			JOIN messages msg ON msg.chat_id = x.chat_id AND msg.date > now() - interval '30 days'
				AND msg.seq >= cm.visible_from_seq AND msg.from_id <> a.owner_id AND msg.deleted_at IS NULL
			WHERE a.owner_id = $1 AND a.source IN ('telegram', 'zalo')
			GROUP BY x.account_id, msg.from_id)
		SELECT u.id, a.source, u.name, sum(c.n)::int, coalesce(s.role, '')
		FROM counts c
		JOIN external_accounts a ON a.id = c.account_id
		JOIN external_users eu ON eu.user_id = c.from_id AND eu.account_id = a.id
		JOIN users u ON u.id = c.from_id AND u.tenant_id = $2
		LEFT JOIN contact_role_suggestions s ON s.owner_id = a.owner_id AND s.user_id = u.id
		WHERE `+candidateFilter+`
		GROUP BY u.id, a.source, u.name, s.role
		ORDER BY sum(c.n) DESC, u.id LIMIT $3`, owner, s.tenantID, maxCandidates)
	if err != nil {
		return nil, fmt.Errorf("replyassist: contact candidates: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*appv1.ContactCandidate, error) {
		var c appv1.ContactCandidate
		var app, role string
		if err := row.Scan(&c.UserId, &app, &c.Name, &c.MessageCount, &role); err != nil {
			return nil, err
		}
		c.App, c.SuggestedRole = reverse(appNames, app), reverse(roleNames, role)
		return &c, nil
	})
	if err != nil {
		return nil, fmt.Errorf("replyassist: contact candidates: %w", err)
	}
	return out, nil
}

// PutContactSuggestions keeps the roles a machine of owner guessed, for
// people of owner's bridge accounts without a profile; it returns how many
// it kept.
func (s *Service) PutContactSuggestions(ctx context.Context, owner int64, list []*appv1.ContactSuggestion) (int32, error) {
	if len(list) > maxSuggestions {
		return 0, invalid("suggestions holds at most 50")
	}
	// One guess per person (the last one), so the upsert touches each row once.
	byUser := make(map[int64]string, len(list))
	for _, sg := range list {
		role, ok := roleNames[sg.GetRole()]
		if !ok || sg.GetUserId() <= 0 {
			return 0, invalid("each suggestion needs a user_id and a role")
		}
		byUser[sg.GetUserId()] = role
	}
	ids, roles := make([]int64, 0, len(byUser)), make([]string, 0, len(byUser))
	for id, role := range byUser {
		ids, roles = append(ids, id), append(roles, role)
	}
	var stored int32
	err := s.inTx(ctx, owner, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `
			DELETE FROM contact_role_suggestions WHERE owner_id = $1 AND created_at < now() - interval '30 days'`, owner); err != nil {
			return fmt.Errorf("replyassist: prune suggestions: %w", err)
		}
		tag, err := tx.Exec(ctx, `
			INSERT INTO contact_role_suggestions (owner_id, user_id, role)
			SELECT $1::bigint, u.id, g.role FROM unnest($2::bigint[], $3::text[]) AS g (user_id, role)
			JOIN external_users eu ON eu.user_id = g.user_id
			JOIN external_accounts a ON a.id = eu.account_id
			JOIN users u ON u.id = g.user_id
			WHERE `+candidateFilter+`
			ON CONFLICT (owner_id, user_id) DO UPDATE SET role = excluded.role, created_at = now()`,
			owner, ids, roles)
		if err != nil {
			return fmt.Errorf("replyassist: store suggestions: %w", err)
		}
		stored = int32(tag.RowsAffected())
		return nil
	})
	if err != nil {
		return 0, err
	}
	return stored, nil
}
