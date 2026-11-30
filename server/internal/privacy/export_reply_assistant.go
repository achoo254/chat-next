package privacy

import (
	"encoding/json"
	"fmt"

	"app.local/server/internal/namemarks"
	"app.local/server/internal/peoplenames"
	"github.com/jackc/pgx/v5"
)

// replyAssistantFile holds what the reply assistant keeps for the user:
// their contact profiles, open items, roles guessed for people they may
// add, stored analyses, what they did with the drafts and the AI settings
// and instructions of their chats (with their own settings in profile.json).
const replyAssistantFile = "reply_assistant.json"

// markedText is where a part of replyAssistantFile keeps text with name
// marks, and the flag that says whether a row does.
type markedText struct {
	part, text, flag string
	ids              func(value json.RawMessage) ([]int64, error)
	show             func(value json.RawMessage, names peoplenames.Names) (json.RawMessage, error)
}

var markedTexts = []markedText{
	{"contact_profiles", "ai_summary", "ai_name_marks", textIDs, showText},
	{"open_items", "text", "name_marks", textIDs, showText},
	{"chat_analyses", "result", "name_marks",
		func(value json.RawMessage) ([]int64, error) { return namemarks.ResultIDs(value) },
		func(value json.RawMessage, names peoplenames.Names) (json.RawMessage, error) {
			return namemarks.ShowResult(value, names.Of)
		}},
}

func textIDs(value json.RawMessage) ([]int64, error) {
	var text string
	err := json.Unmarshal(value, &text)
	return namemarks.IDs(text), err
}

func showText(value json.RawMessage, names peoplenames.Names) (json.RawMessage, error) {
	var text string
	if err := json.Unmarshal(value, &text); err != nil {
		return nil, err
	}
	return json.Marshal(namemarks.Show(text, names.Of))
}

// writeReplyAssistant writes replyAssistantFile. Each part is one JSON
// array built by the database (an empty array when there is nothing),
// without the columns that only serve the server, and with the names as the
// app shows them, all of one moment.
func (w *exportWriter) writeReplyAssistant() error {
	parts := map[string]json.RawMessage{}
	err := pgx.BeginTxFunc(w.ctx, w.s.pool, pgx.TxOptions{AccessMode: pgx.ReadOnly, IsoLevel: pgx.RepeatableRead}, func(tx pgx.Tx) error {
		var profiles, items, roles, analyses, outcomes, chatSettings []byte
		if err := tx.QueryRow(w.ctx, `
			SELECT
				coalesce((SELECT jsonb_agg(to_jsonb(p) - '{owner_id,revision,incarnation,ai_name_refs}'::text[] ORDER BY p.created_at, p.user_id)
					FROM contact_profiles p WHERE p.owner_id = $1), '[]'),
				coalesce((SELECT jsonb_agg(to_jsonb(o)
					- '{owner_id,name_refs,visible_from_seq,remind_batch,remind_claimed_at,remind_due_at}'::text[] ORDER BY o.created_at, o.id)
					FROM contact_open_items o WHERE o.owner_id = $1), '[]'),
				coalesce((SELECT jsonb_agg(to_jsonb(r) - 'owner_id' ORDER BY r.created_at, r.user_id)
					FROM contact_role_suggestions r WHERE r.owner_id = $1), '[]'),
				coalesce((SELECT jsonb_agg(to_jsonb(a) - 'owner_id' ORDER BY a.created_at, a.id)
					FROM chat_reply_analyses a WHERE a.owner_id = $1), '[]'),
				coalesce((SELECT jsonb_agg(to_jsonb(d) - 'owner_id' ORDER BY d.created_at, d.id)
					FROM reply_draft_outcomes d WHERE d.owner_id = $1), '[]'),
				coalesce((SELECT jsonb_agg(to_jsonb(s) - 'owner_id' ORDER BY s.updated_at, s.chat_id)
					FROM chat_ai_settings s WHERE s.owner_id = $1), '[]')`,
			w.job.userID).Scan(&profiles, &items, &roles, &analyses, &outcomes, &chatSettings); err != nil {
			return err
		}
		parts = map[string]json.RawMessage{
			"contact_profiles": profiles, "open_items": items, "role_suggestions": roles, "chat_analyses": analyses,
			"draft_outcomes": outcomes, "chat_ai_settings": chatSettings,
		}
		return w.showNames(tx, parts)
	})
	if err != nil {
		return fmt.Errorf("privacy: export reply assistant: %w", err)
	}
	return w.writeJSON(replyAssistantFile, parts)
}

// showNames puts the names into the rows that hold marks, and removes the
// flags that say so.
func (w *exportWriter) showNames(tx pgx.Tx, parts map[string]json.RawMessage) error {
	rows := map[string][]map[string]json.RawMessage{}
	var ids []int64
	for _, m := range markedTexts {
		var list []map[string]json.RawMessage
		if err := json.Unmarshal(parts[m.part], &list); err != nil {
			return err
		}
		rows[m.part] = list
		for _, row := range list {
			if string(row[m.flag]) != "true" {
				continue
			}
			found, err := m.ids(row[m.text])
			if err != nil {
				return err
			}
			ids = append(ids, found...)
		}
	}
	names, err := peoplenames.Load(w.ctx, tx, w.s.cfg.TenantID, w.job.userID, ids)
	if err != nil {
		return err
	}
	for _, m := range markedTexts {
		for _, row := range rows[m.part] {
			if string(row[m.flag]) == "true" {
				if row[m.text], err = m.show(row[m.text], names); err != nil {
					return err
				}
			}
			delete(row, m.flag)
		}
		if parts[m.part], err = json.Marshal(rows[m.part]); err != nil {
			return err
		}
	}
	return nil
}
