package privacy

import (
	"encoding/json"
	"fmt"
)

// replyAssistantFile holds what the reply assistant keeps for the user:
// their contact profiles, open items, stored analyses and what they did
// with the drafts (with their own settings in profile.json).
const replyAssistantFile = "reply_assistant.json"

// writeReplyAssistant writes replyAssistantFile. Each part is one JSON
// array built by the database (an empty array when there is nothing).
func (w *exportWriter) writeReplyAssistant() error {
	var profiles, items, analyses, outcomes []byte
	err := w.s.pool.QueryRow(w.ctx, `
		SELECT
			coalesce((SELECT jsonb_agg(to_jsonb(p) - 'owner_id' ORDER BY p.created_at, p.user_id)
				FROM contact_profiles p WHERE p.owner_id = $1), '[]'),
			coalesce((SELECT jsonb_agg(to_jsonb(o) - 'owner_id' ORDER BY o.created_at, o.id)
				FROM contact_open_items o WHERE o.owner_id = $1), '[]'),
			coalesce((SELECT jsonb_agg(to_jsonb(a) - 'owner_id' ORDER BY a.created_at, a.id)
				FROM chat_reply_analyses a WHERE a.owner_id = $1), '[]'),
			coalesce((SELECT jsonb_agg(to_jsonb(d) - 'owner_id' ORDER BY d.created_at, d.id)
				FROM reply_draft_outcomes d WHERE d.owner_id = $1), '[]')`,
		w.job.userID).Scan(&profiles, &items, &analyses, &outcomes)
	if err != nil {
		return fmt.Errorf("privacy: export reply assistant: %w", err)
	}
	return w.writeJSON(replyAssistantFile, map[string]json.RawMessage{
		"contact_profiles": profiles, "open_items": items, "chat_analyses": analyses, "draft_outcomes": outcomes,
	})
}
