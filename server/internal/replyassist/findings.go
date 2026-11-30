package replyassist

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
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

// aiUpdate is what a result says of one person, within its bounds; an empty
// field keeps the stored one.
type aiUpdate struct {
	summary string
	topics  []string
}

// aiUpdates merges updates by person (the last of a field that is not empty
// counts) and drops those out of their bounds, with the people in the order
// of their ids.
func aiUpdates(updates []*appv1.ContactAIUpdate) (map[int64]aiUpdate, []int64) {
	merged := map[int64]aiUpdate{}
	for _, u := range updates {
		summary, ok := cleanText(u.GetAiSummary(), maxSummary, true)
		topics, okTopics := cleanList(u.GetAiTopics())
		if !ok || !okTopics || summary == "" && len(topics) == 0 {
			continue
		}
		m := merged[u.GetUserId()]
		if summary != "" {
			m.summary = summary
		}
		if len(topics) > 0 {
			m.topics = topics
		}
		merged[u.GetUserId()] = m
	}
	return merged, slices.Sorted(maps.Keys(merged))
}

// applyFindings writes the AI fields and open items of a stored analysis,
// only for Telegram people owner keeps a profile of who are members of the
// chat and whose profile the run was handed; the others are dropped, and so
// is a finding out of its bounds (one bad finding must not lose a run's
// whole result). The AI fields are only written to a profile nobody changed
// since, so the owner's edit or another chat's result stays; an open item
// only needs the profile not to have been removed and added again. AI
// fields with a source chat the owner hides from AI stay as they are, for
// when it is shown again. It returns the people whose profile changed.
func (s *Service) applyFindings(ctx context.Context, q querier, owner, chatID, analysisID int64, given handed, m *appv1.PutChatAnalysisRequest) ([]int64, error) {
	updates, people := aiUpdates(m.GetProfileUpdates())
	all := slices.Clone(people)
	for _, f := range m.GetOpenItems() {
		all = append(all, f.GetUserId())
	}
	// Erasing a person removes their profile without the owner's lock: held
	// here, in the order everything locks several, so that an item never
	// refers to a profile that just went.
	if _, err := q.Exec(ctx, `
		SELECT 1 FROM contact_profiles WHERE owner_id = $1 AND user_id = ANY($2) ORDER BY user_id FOR NO KEY UPDATE`, owner, all); err != nil {
		return nil, fmt.Errorf("replyassist: lock profiles: %w", err)
	}
	var touched []int64
	changed := 0
	for _, userID := range people {
		read, ok := given.Profiles[userID]
		if !ok || !read.MayUpdate {
			continue
		}
		u := updates[userID]
		tag, err := q.Exec(ctx, `
			UPDATE contact_profiles p SET
				ai_summary = CASE WHEN $3 = '' THEN p.ai_summary ELSE $3 END,
				ai_topics = CASE WHEN cardinality($4::text[]) = 0 THEN p.ai_topics ELSE $4 END,
				ai_source_chats = CASE WHEN $5 = ANY(p.ai_source_chats) THEN p.ai_source_chats ELSE p.ai_source_chats || $5::bigint END,
				ai_updated_at = now(), updated_at = now()
			WHERE p.owner_id = $1 AND p.user_id = $2 AND p.app = 'telegram' AND p.revision = $6 AND p.incarnation = $7
				AND NOT `+sourceHidden+`
				AND EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id = $5 AND m.user_id = $2 AND m.left_at IS NULL)`,
			owner, userID, u.summary, append([]string{}, u.topics...), chatID, read.Revision, read.Incarnation)
		if err != nil {
			return nil, fmt.Errorf("replyassist: update profile from analysis: %w", err)
		}
		if tag.RowsAffected() > 0 {
			touched = append(touched, userID)
		} else {
			changed++
		}
	}
	if changed > 0 {
		s.logger.Info("replyassist: profile updates of an analysis not written", "count", changed)
	}
	for _, f := range m.GetOpenItems() {
		read, ok := given.Profiles[f.GetUserId()]
		if !ok {
			continue
		}
		added, err := addFoundItem(ctx, q, owner, chatID, analysisID, read.Incarnation, f)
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
