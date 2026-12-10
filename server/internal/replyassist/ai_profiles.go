package replyassist

import (
	"context"
	"errors"
	"fmt"

	appv1 "app.local/server/gen/app/v1"
	"github.com/jackc/pgx/v5"
)

// ChatProfilesForAI are the profiles of the members of chatID that an AI
// session of that chat may read (the chat's AI panel): everything the owner
// wrote, and the AI summary and topics only where an analysis of the chat
// could read them (accessForAI), with the names shown. A chat the owner is
// not in answers ErrChatNotFound, one they hid from AI ErrHidden.
func (s *Service) ChatProfilesForAI(ctx context.Context, owner, chatID int64) ([]*appv1.ContactProfile, error) {
	var out []*appv1.ContactProfile
	err := pgx.BeginTxFunc(ctx, s.pool, readOnly, func(tx pgx.Tx) error {
		var hidden bool
		err := tx.QueryRow(ctx, `
			SELECT m.hidden_from_ai FROM chats c
			JOIN chat_members m ON m.chat_id = c.id AND m.user_id = $2 AND m.left_at IS NULL AND m.banned_at IS NULL
			WHERE c.id = $1 AND c.tenant_id = $3 AND c.deleted_at IS NULL`, chatID, owner, s.tenantID).Scan(&hidden)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			return ErrChatNotFound
		case err != nil:
			return fmt.Errorf("replyassist: load chat: %w", err)
		case hidden:
			return ErrHidden
		}
		profiles, err := chatProfiles(ctx, tx, owner, chatID)
		if err != nil {
			return err
		}
		access, err := s.accessForAI(ctx, tx, owner, chatID, profiles, nil)
		if err != nil {
			return err
		}
		for i, p := range profiles {
			if access.withheld[p.GetUserId()] {
				p.AiSummary, p.AiTopics, p.AiUpdatedAt = "", nil, 0
				p.naming = naming{}
				profiles[i] = p
			}
		}
		if _, err := s.showNames(ctx, tx, owner, profiles, nil, nil); err != nil {
			return err
		}
		out = contactProfiles(profiles)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}
