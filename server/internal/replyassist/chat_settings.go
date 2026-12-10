package replyassist

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	appv1 "app.local/server/gen/app/v1"
	"github.com/jackc/pgx/v5"
)

const (
	// maxInstructions bounds a chat's instructions, in characters.
	maxInstructions = 2000
	// maxListedChatSettings bounds ListChatAiSettings.
	maxListedChatSettings = 200
)

// inChat reports whether owner is an active member of the chat, of any
// app and hidden from AI or not; lock holds the member row (leaving the
// chat removes its settings).
func (s *Service) inChat(ctx context.Context, q querier, owner, chatID int64, lock string) error {
	var one int
	err := q.QueryRow(ctx, `
		SELECT 1 FROM chats c JOIN chat_members m ON m.chat_id = c.id AND m.user_id = $2 AND m.left_at IS NULL AND m.banned_at IS NULL
		WHERE c.id = $1 AND c.tenant_id = $3 AND c.deleted_at IS NULL`+lock, chatID, owner, s.tenantID).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrChatNotFound
	}
	if err != nil {
		return fmt.Errorf("replyassist: chat member: %w", err)
	}
	return nil
}

// lockChat takes the chat row in the mode the foreign keys of this package's
// rows take it, before any member row: package chat locks the chat first
// too, and the other order would deadlock with it. A statement of its own,
// so what is read next sees what a transaction waited for committed.
func lockChat(ctx context.Context, tx pgx.Tx, chatID int64) error {
	if _, err := tx.Exec(ctx, `SELECT 1 FROM chats WHERE id = $1 FOR KEY SHARE`, chatID); err != nil {
		return fmt.Errorf("replyassist: lock chat: %w", err)
	}
	return nil
}

// GetChatAiSettings reads owner's settings of a chat.
func (s *Service) GetChatAiSettings(ctx context.Context, owner, chatID int64) (*appv1.ChatAiSettings, error) {
	if err := s.inChat(ctx, s.pool, owner, chatID, ""); err != nil {
		return nil, err
	}
	out := &appv1.ChatAiSettings{ChatId: chatID}
	err := s.pool.QueryRow(ctx, `SELECT instructions FROM chat_ai_settings WHERE owner_id = $1 AND chat_id = $2`,
		owner, chatID).Scan(&out.Instructions)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("replyassist: chat settings: %w", err)
	}
	return out, nil
}

// SetChatAiSettings replaces owner's settings of a chat; no instructions
// removes them.
func (s *Service) SetChatAiSettings(ctx context.Context, owner int64, in *appv1.ChatAiSettings) (*appv1.ChatAiSettings, error) {
	chatID := in.GetChatId()
	text := strings.TrimSpace(in.GetInstructions())
	if utf8.RuneCountInString(text) > maxInstructions || strings.ContainsRune(text, 0) {
		return nil, invalid("instructions must be at most 2000 characters")
	}
	err := s.inTx(ctx, owner, func(tx pgx.Tx) error {
		if err := lockChat(ctx, tx, chatID); err != nil {
			return err
		}
		if err := s.inChat(ctx, tx, owner, chatID, " FOR SHARE OF m"); err != nil {
			return err
		}
		if text == "" {
			if _, err := tx.Exec(ctx, `DELETE FROM chat_ai_settings WHERE owner_id = $1 AND chat_id = $2`, owner, chatID); err != nil {
				return fmt.Errorf("replyassist: clear chat settings: %w", err)
			}
			return nil
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO chat_ai_settings (owner_id, chat_id, instructions) VALUES ($1, $2, $3)
			ON CONFLICT (owner_id, chat_id) DO UPDATE SET instructions = excluded.instructions, updated_at = now()`,
			owner, chatID, text); err != nil {
			return fmt.Errorf("replyassist: set chat settings: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.chatSettingsChanged(ctx, owner, chatID)
	return &appv1.ChatAiSettings{ChatId: chatID, Instructions: text}, nil
}

// ListChatAiSettings lists owner's chats with instructions of their own (a row
// holds instructions).
func (s *Service) ListChatAiSettings(ctx context.Context, owner int64) ([]*appv1.ChatAiSettings, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT chat_id, instructions FROM chat_ai_settings
		WHERE owner_id = $1 ORDER BY updated_at DESC, chat_id LIMIT $2`, owner, maxListedChatSettings)
	if err != nil {
		return nil, fmt.Errorf("replyassist: list chat settings: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*appv1.ChatAiSettings, error) {
		var c appv1.ChatAiSettings
		if err := row.Scan(&c.ChatId, &c.Instructions); err != nil {
			return nil, err
		}
		return &c, nil
	})
	if err != nil {
		return nil, fmt.Errorf("replyassist: list chat settings: %w", err)
	}
	return out, nil
}
