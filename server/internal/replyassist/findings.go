package replyassist

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/namemarks"
	"app.local/server/internal/peoplenames"
	"github.com/jackc/pgx/v5"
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
// of their ids. A topic names no one: one with a mark of the run is dropped.
func aiUpdates(updates []*appv1.ContactAIUpdate, given handed, run namemarks.Run) (map[int64]aiUpdate, []int64) {
	merged := map[int64]aiUpdate{}
	for _, u := range updates {
		var summary string
		var ok bool
		topics := u.GetAiTopics()
		if given.Marks {
			summary, ok = cleanMarked(run.Store(u.GetAiSummary()), maxSummary)
			topics = slices.DeleteFunc(slices.Clone(topics), run.Marked)
		} else {
			summary, ok = cleanText(u.GetAiSummary(), maxSummary, true)
		}
		topics, okTopics := cleanList(topics)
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

// nameFinder finds the names a run may have copied: of the people whose
// names it was handed and those its texts name, as they are called now. A
// name changed during the run and copied without a mark is missed: no copy
// of the names is kept.
func (s *Service) nameFinder(ctx context.Context, q querier, owner int64, given handed) (*namemarks.Finder, error) {
	// The profiles are in People too, but not of a run the previous binary
	// began.
	ids := union(given.People, given.Refs, slices.Collect(maps.Keys(given.Profiles)))
	names, err := peoplenames.Load(ctx, q, s.tenantID, owner, ids)
	if err != nil {
		return nil, err
	}
	f := &namemarks.Finder{}
	for _, id := range ids {
		if name, ok := names[id]; ok && id != owner && name != namemarks.Deleted {
			f.Add(name, id)
		}
	}
	return f, nil
}

// found lists the people f finds in texts.
func found(f *namemarks.Finder, texts ...string) []int64 {
	var out []int64
	for _, text := range texts {
		for _, m := range f.Find(namemarks.Normal(text, false)) {
			out = append(out, m.IDs...)
		}
	}
	return out
}

// applyFindings writes the AI fields and open items of a stored analysis,
// only for Telegram people owner keeps a profile of who are members of the
// chat and whose profile the run was handed; the others are dropped, and so
// is a finding out of its bounds (one bad finding must not lose a run's
// whole result). The AI fields are only written to a profile nobody changed
// since, so the owner's edit or another chat's result stays; an open item
// only needs the profile not to have been removed and added again. AI
// fields with a source chat the owner hides from AI stay as they are, for
// when it is shown again. Each text is stored with who it names; what the
// old AI fields named still counts. It returns the people whose profile
// changed.
func (s *Service) applyFindings(ctx context.Context, q querier, owner int64, c chatInfo, analysisID int64, given handed, m *appv1.PutChatAnalysisRequest) ([]int64, error) {
	run := given.run(owner)
	updates, people := aiUpdates(m.GetProfileUpdates(), given, run)
	all := slices.Clone(people)
	for _, f := range m.GetOpenItems() {
		all = append(all, f.GetUserId())
	}
	// Erasing a person removes their profile without the owner's lock: held
	// here, in the order everything locks several, so that an item never
	// refers to a profile that just went.
	rows, err := q.Query(ctx, `
		SELECT user_id, ai_summary, cardinality(ai_topics) > 0, ai_name_marks, ai_name_refs FROM contact_profiles
		WHERE owner_id = $1 AND user_id = ANY($2) ORDER BY user_id FOR NO KEY UPDATE`, owner, all)
	if err != nil {
		return nil, fmt.Errorf("replyassist: lock profiles: %w", err)
	}
	// What the AI fields of each named; nothing of empty ones.
	before := map[int64]naming{}
	var id int64
	var summary string
	var topics bool
	var old naming
	if _, err := pgx.ForEachRow(rows, []any{&id, &summary, &topics, &old.Marks, &old.Refs}, func() error {
		if summary != "" || topics {
			before[id] = naming{Marks: old.Marks, Refs: old.people(summary)}
		}
		return nil
	}); err != nil {
		return nil, fmt.Errorf("replyassist: lock profiles: %w", err)
	}
	names, err := s.nameFinder(ctx, q, owner, given)
	if err != nil {
		return nil, err
	}
	var touched []int64
	changed := 0
	for _, userID := range people {
		read, ok := given.Profiles[userID]
		if !ok || !read.MayUpdate {
			continue
		}
		u := updates[userID]
		n := before[userID]
		if u.summary != "" {
			n.Marks = given.Marks
		}
		written := naming{Marks: given.Marks}
		n.Refs = union(n.Refs, written.marked(u.summary), found(names, append([]string{u.summary}, u.topics...)...))
		tag, err := q.Exec(ctx, `
			UPDATE contact_profiles p SET
				ai_summary = CASE WHEN $3 = '' THEN p.ai_summary ELSE $3 END,
				ai_topics = CASE WHEN cardinality($4::text[]) = 0 THEN p.ai_topics ELSE $4 END,
				ai_name_marks = $8, ai_name_refs = $9,
				ai_source_chats = CASE WHEN $5 = ANY(p.ai_source_chats) THEN p.ai_source_chats ELSE p.ai_source_chats || $5::bigint END,
				ai_updated_at = now(), updated_at = now()
			WHERE p.owner_id = $1 AND p.user_id = $2 AND p.app = 'telegram' AND p.revision = $6 AND p.incarnation = $7
				AND NOT `+sourceHidden+`
				AND EXISTS (SELECT 1 FROM chat_members m WHERE m.chat_id = $5 AND m.user_id = $2 AND m.left_at IS NULL)`,
			owner, userID, u.summary, append([]string{}, u.topics...), c.ID, read.Revision, read.Incarnation, n.Marks, n.Refs)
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
	items := foundItems{s: s, q: q, owner: owner, chat: c, analysisID: analysisID, given: given, run: run, names: names}
	for _, f := range m.GetOpenItems() {
		added, err := items.add(ctx, f)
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
