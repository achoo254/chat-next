package replyassist

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"

	appv1 "app.local/server/gen/app/v1"
)

// Bounds of a result.
const (
	maxResultBytes = 64 << 10
	maxFindings    = 50
	maxDurationMs  = 3_600_000
)

var modelRE = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)

// checkPut checks the shape of a result before anything is read.
func checkPut(m *appv1.PutChatAnalysisRequest) error {
	switch {
	case m.GetRunId() <= 0 || m.GetChatId() <= 0:
		return invalid("run_id and chat_id are required")
	case m.GetThroughSeq() <= 0:
		return invalid("through_seq must be positive")
	case !modelRE.MatchString(m.GetModel()):
		return invalid("model must be 1 to 64 characters of a-z, 0-9, '.', '_' and '-'")
	case m.GetDurationMs() < 0 || m.GetDurationMs() > maxDurationMs:
		return invalid("duration_ms must be 0 to one hour")
	case len(m.GetResultJson()) > maxResultBytes:
		return invalid("result_json is larger than 64 KiB")
	case len(m.GetProfileUpdates()) > maxFindings || len(m.GetOpenItems()) > maxFindings:
		return invalid("profile_updates and open_items hold at most 50 each")
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal([]byte(m.GetResultJson()), &obj); err != nil || obj == nil {
		return invalid("result_json must be a JSON object")
	}
	return nil
}

// applyFindings writes the AI fields and open items of a stored analysis,
// only for Telegram people owner keeps a profile of who are members of the
// chat; the others are dropped, and so is a finding out of its bounds (one
// bad finding must not lose a run's whole result). AI fields with a source
// chat the owner hides from AI stay as they are, for when it is shown
// again. It returns the people whose profile changed.
func applyFindings(ctx context.Context, q querier, owner, chatID, analysisID int64, m *appv1.PutChatAnalysisRequest) ([]int64, error) {
	var touched []int64
	for _, u := range m.GetProfileUpdates() {
		summary, ok := cleanText(u.GetAiSummary(), maxSummary, true)
		topics, okTopics := cleanList(u.GetAiTopics())
		if !ok || !okTopics || summary == "" && len(topics) == 0 {
			continue
		}
		tag, err := q.Exec(ctx, `
			UPDATE contact_profiles p SET
				ai_summary = CASE WHEN $3 = '' THEN p.ai_summary ELSE $3 END,
				ai_topics = CASE WHEN cardinality($4::text[]) = 0 THEN p.ai_topics ELSE $4 END,
				ai_source_chats = CASE WHEN $5 = ANY(p.ai_source_chats) THEN p.ai_source_chats ELSE p.ai_source_chats || $5::bigint END,
				ai_updated_at = now(), updated_at = now()
			WHERE p.owner_id = $1 AND p.user_id = $2 AND p.app = 'telegram' AND NOT `+sourceHidden+`
				AND EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id = $5 AND m.user_id = $2 AND m.left_at IS NULL)`,
			owner, u.GetUserId(), summary, topics, chatID)
		if err != nil {
			return nil, fmt.Errorf("replyassist: update profile from analysis: %w", err)
		}
		if tag.RowsAffected() > 0 {
			touched = append(touched, u.GetUserId())
		}
	}
	for _, f := range m.GetOpenItems() {
		added, err := addFoundItem(ctx, q, owner, chatID, analysisID, f)
		if err != nil {
			return nil, err
		}
		if added {
			touched = append(touched, f.GetUserId())
		}
	}
	slices.Sort(touched)
	return slices.Compact(touched), nil
}
