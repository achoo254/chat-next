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

// The stored names; "" follows the default (or keeps it, in a request).
var triggers = map[string]appv1.ReplyTrigger{
	"":       appv1.ReplyTrigger_REPLY_TRIGGER_UNSPECIFIED,
	"open":   appv1.ReplyTrigger_REPLY_TRIGGER_OPEN,
	"manual": appv1.ReplyTrigger_REPLY_TRIGGER_MANUAL,
}

var models = map[string]appv1.ReplyModel{
	"":       appv1.ReplyModel_REPLY_MODEL_UNSPECIFIED,
	"auto":   appv1.ReplyModel_REPLY_MODEL_AUTO,
	"sonnet": appv1.ReplyModel_REPLY_MODEL_SONNET,
	"opus":   appv1.ReplyModel_REPLY_MODEL_OPUS,
}

func triggerName(t appv1.ReplyTrigger) (string, error) {
	for name, value := range triggers {
		if value == t {
			return name, nil
		}
	}
	return "", invalid("unknown trigger")
}

func modelName(m appv1.ReplyModel) (string, error) {
	for name, value := range models {
		if value == m {
			return name, nil
		}
	}
	return "", invalid("unknown model")
}

// loadDefaults reads the defaults of owner's chats (the first ones without
// a profile row); the caps are left out.
func loadDefaults(ctx context.Context, q querier, owner int64) (*appv1.ReplySettings, error) {
	private, group, model := true, true, "auto"
	err := q.QueryRow(ctx, `SELECT reply_auto_private, reply_auto_group, reply_model FROM advisor_profiles WHERE user_id = $1`,
		owner).Scan(&private, &group, &model)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("replyassist: load defaults: %w", err)
	}
	return &appv1.ReplySettings{PrivateTrigger: openOrManual(private), GroupTrigger: openOrManual(group), Model: models[model]}, nil
}

func openOrManual(open bool) appv1.ReplyTrigger {
	if open {
		return appv1.ReplyTrigger_REPLY_TRIGGER_OPEN
	}
	return appv1.ReplyTrigger_REPLY_TRIGGER_MANUAL
}

// effective is what holds for one chat: its own settings over the defaults.
type effective struct {
	Trigger, Model, Instructions string
}

func loadEffective(ctx context.Context, q querier, owner int64, c chatInfo) (effective, error) {
	var e effective
	err := q.QueryRow(ctx, `
		SELECT
			coalesce(nullif(s.reply_trigger, ''), CASE WHEN CASE WHEN $3 THEN p.reply_auto_private ELSE p.reply_auto_group END IS FALSE
				THEN 'manual' ELSE 'open' END),
			coalesce(nullif(s.reply_model, ''), p.reply_model, 'auto'),
			coalesce(s.instructions, '')
		FROM (SELECT 1) one
		LEFT JOIN advisor_profiles p ON p.user_id = $1
		LEFT JOIN chat_ai_settings s ON s.owner_id = $1 AND s.chat_id = $2`, owner, c.ID, c.Private).Scan(&e.Trigger, &e.Model, &e.Instructions)
	if err != nil {
		return effective{}, fmt.Errorf("replyassist: load chat settings: %w", err)
	}
	return e, nil
}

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

// GetChatAiSettings reads owner's settings of a chat.
func (s *Service) GetChatAiSettings(ctx context.Context, owner, chatID int64) (*appv1.ChatAiSettings, error) {
	if err := s.inChat(ctx, s.pool, owner, chatID, ""); err != nil {
		return nil, err
	}
	out := &appv1.ChatAiSettings{ChatId: chatID}
	var trigger, model string
	err := s.pool.QueryRow(ctx, `
		SELECT reply_trigger, reply_model, instructions FROM chat_ai_settings WHERE owner_id = $1 AND chat_id = $2`,
		owner, chatID).Scan(&trigger, &model, &out.Instructions)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("replyassist: chat settings: %w", err)
	}
	out.Trigger, out.Model = triggers[trigger], models[model]
	return out, nil
}

// SetChatAiSettings replaces owner's settings of a chat.
func (s *Service) SetChatAiSettings(ctx context.Context, owner int64, in *appv1.ChatAiSettings) (*appv1.ChatAiSettings, error) {
	chatID := in.GetChatId()
	trigger, err := triggerName(in.GetTrigger())
	if err != nil {
		return nil, err
	}
	model, err := modelName(in.GetModel())
	if err != nil {
		return nil, err
	}
	text := strings.TrimSpace(in.GetInstructions())
	if utf8.RuneCountInString(text) > maxInstructions || strings.ContainsRune(text, 0) {
		return nil, invalid("instructions must be at most 2000 characters")
	}
	err = s.inTx(ctx, owner, func(tx pgx.Tx) error {
		if err := lockChat(ctx, tx, chatID); err != nil {
			return err
		}
		if err := s.inChat(ctx, tx, owner, chatID, " FOR SHARE OF m"); err != nil {
			return err
		}
		if trigger == "" && model == "" && text == "" {
			if _, err := tx.Exec(ctx, `DELETE FROM chat_ai_settings WHERE owner_id = $1 AND chat_id = $2`, owner, chatID); err != nil {
				return fmt.Errorf("replyassist: clear chat settings: %w", err)
			}
			return nil
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO chat_ai_settings (owner_id, chat_id, reply_trigger, reply_model, instructions) VALUES ($1, $2, $3, $4, $5)
			ON CONFLICT (owner_id, chat_id) DO UPDATE SET reply_trigger = excluded.reply_trigger,
				reply_model = excluded.reply_model, instructions = excluded.instructions, updated_at = now()`,
			owner, chatID, trigger, model, text); err != nil {
			return fmt.Errorf("replyassist: set chat settings: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.analysisChanged(ctx, owner, chatID)
	return &appv1.ChatAiSettings{ChatId: chatID, Trigger: in.GetTrigger(), Model: in.GetModel(), Instructions: text}, nil
}

// ListChatAiSettings lists owner's chats with settings of their own.
func (s *Service) ListChatAiSettings(ctx context.Context, owner int64) ([]*appv1.ChatAiSettings, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT chat_id, reply_trigger, reply_model, instructions FROM chat_ai_settings
		WHERE owner_id = $1 ORDER BY updated_at DESC, chat_id LIMIT $2`, owner, maxListedChatSettings)
	if err != nil {
		return nil, fmt.Errorf("replyassist: list chat settings: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*appv1.ChatAiSettings, error) {
		var c appv1.ChatAiSettings
		var trigger, model string
		if err := row.Scan(&c.ChatId, &trigger, &model, &c.Instructions); err != nil {
			return nil, err
		}
		c.Trigger, c.Model = triggers[trigger], models[model]
		return &c, nil
	})
	if err != nil {
		return nil, fmt.Errorf("replyassist: list chat settings: %w", err)
	}
	return out, nil
}
