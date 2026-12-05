package chatmcp

import (
	"context"
	"time"

	"app.local/server/internal/kb"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// The memory check («Kiểm tra trí nhớ»): the user asks their AI to check
// the memory; it reads it with kb_memory_review, proposes changes and makes
// the ones the user approves with one kb_memory_apply (package kb,
// memory_review.go). tunelo asks the user on their device before every
// kb_memory_apply, with every change listed.

// kbReviewRules tell the AI how to check the memory; every page repeats
// them, so a session that only reads a page still has them.
const kbReviewRules = `How to check the memory (only because the user asked):
- Read every page (next_offset) before proposing anything; a topic's lines are numbered and most are dated (the day the fact was written).
- Duplicate: two lines saying the same thing. Propose remove_line on the older copy (or merge_lines into one), citing the line that stays as evidence.
- Contradiction: two lines that cannot both be true now. If one is later, propose rewrite_line or mark_outdated on the older, citing the later line; if it is unclear which holds, ask the user instead of changing anything.
- Possibly outdated: only with evidence, a later dated line that replaces it (mark_outdated, or remove_line when the user wants it gone). No evidence, no conclusion: never call a fact outdated by its age alone.
- Lines alike in words but about different things (tea and coffee, two projects) are not duplicates: leave them.
- Facts true at different times (lived in A in 2025, moved to B in 2026) are history, not contradictions: keep both with their dates, or mark the older outdated citing the later one.
- merge_topics moves the lines of one topic into another on the same subject (same chat, same repo and machine, both sensitive or both not) and puts the emptied topic in the trash.
- set_scope gives a topic its scope: repo (true of one code repository only), machine (true of one machine only), or neither (true everywhere). Only with all_scopes, where topics show their repo and machine.
- First show the user every proposal (topic, line, date, before and after, why); then send the ones they agree to in one kb_memory_apply, each with the topic id, title and version and the lines exactly as read. If any topic changed since, nothing is applied: read again. Give the user the undo_url it returns.`

type kbMemoryReviewInput struct {
	ChatID    int64 `json:"chat_id,omitempty" jsonschema:"also the topics of this chat (as kb_memory_index)"`
	AllScopes bool  `json:"all_scopes,omitempty" jsonschema:"also the topics of one repository or one machine (what a machine syncing the memory of its AI tools reads)"`
	Offset    int   `json:"offset,omitempty" jsonschema:"next_offset of the previous page; 0 for the first"`
	Limit     int   `json:"limit,omitempty" jsonschema:"topics per page, 1 to 20; 0 means 10"`
}

type kbLineRefInput struct {
	TopicID string `json:"topic_id" jsonschema:"the topic of the cited line"`
	Version int    `json:"version" jsonschema:"that topic's version as read"`
	Line    int    `json:"line" jsonschema:"the line number as read"`
	Text    string `json:"text" jsonschema:"the line exactly as read"`
}

type kbReviewChangeInput struct {
	Kind          string           `json:"kind" jsonschema:"remove_line, rewrite_line, merge_lines, mark_outdated, merge_topics or set_scope"`
	TopicID       string           `json:"topic_id" jsonschema:"the topic changed (for merge_topics: the one that receives the lines)"`
	Topic         string           `json:"topic" jsonschema:"its title as read"`
	Version       int              `json:"version" jsonschema:"its version as read"`
	Lines         []int            `json:"lines,omitempty" jsonschema:"the line numbers changed (one for rewrite_line and mark_outdated, two or more for merge_lines, none for merge_topics)"`
	Before        []string         `json:"before,omitempty" jsonschema:"each of those lines exactly as read, in the same order"`
	After         string           `json:"after,omitempty" jsonschema:"rewrite_line and merge_lines: the fact that stays, without its date (the date is kept)"`
	SourceTopicID string           `json:"source_topic_id,omitempty" jsonschema:"merge_topics: the topic whose lines move and that goes to the trash"`
	SourceTopic   string           `json:"source_topic,omitempty" jsonschema:"merge_topics: its title as read"`
	SourceVersion int              `json:"source_version,omitempty" jsonschema:"merge_topics: its version as read"`
	Scope         *kbScopeInput    `json:"scope,omitempty" jsonschema:"set_scope: the topic's new scope"`
	Reason        string           `json:"reason" jsonschema:"why, in one short line in the user's language"`
	Evidence      []kbLineRefInput `json:"evidence,omitempty" jsonschema:"the lines this rests on (required for remove_line and mark_outdated: the line that stays, or a later dated line)"`
}

type kbScopeInput struct {
	Repo    string `json:"repo,omitempty" jsonschema:"the code repository (host/owner/name) the topic is true of; empty for every repository"`
	Machine string `json:"machine,omitempty" jsonschema:"the machine the topic is true of; empty for every machine"`
}

type kbMemoryApplyInput struct {
	Changes []kbReviewChangeInput `json:"changes" jsonschema:"the changes the user agreed to, 1 to 20"`
	kbWriteRef
}

func addKBMemoryReview(s *mcp.Server, t *toolset) {
	addTool(s, t, &mcp.Tool{Name: "kb_memory_review", Title: "Read the memory to check it", Annotations: readOnly,
		Description: "Only when the user asks to check their memory («kiểm tra trí nhớ»): one page of the memory topics, oldest first, each with its id, title, version and every line numbered with its date. Read all pages, then propose changes to the user and make the agreed ones with kb_memory_apply. rules says how to judge duplicates, contradictions and outdated facts."},
		kbRun(t, false, func(ctx context.Context, v kb.Viewer, in kbMemoryReviewInput) (any, error) {
			if in.ChatID < 0 {
				return nil, invalidArg("invalid_arguments: chat_id must be positive")
			}
			if in.Limit < 0 || in.Limit > kb.ReviewPageMax {
				return nil, invalidArg("invalid_arguments: limit must be 1 to %d", kb.ReviewPageMax)
			}
			page, err := t.h.cfg.KB.ReviewMemoryForAI(ctx, v, kb.AIPathMCP, in.ChatID, in.AllScopes, in.Offset, in.Limit)
			if err != nil {
				return nil, err
			}
			type topic struct {
				ID           string          `json:"id"`
				Title        string          `json:"title"`
				Version      int             `json:"version"`
				ChatID       *int64          `json:"chat_id"`
				Sensitive    bool            `json:"sensitive"`
				Repo         string          `json:"repo,omitempty"`
				Machine      string          `json:"machine,omitempty"`
				UpdatedAt    string          `json:"updated_at"`
				URL          string          `json:"url"`
				Lines        []kb.MemoryLine `json:"lines"`
				LinesLeftOut int             `json:"lines_left_out,omitempty"`
			}
			topics := make([]topic, 0, len(page.Topics))
			for _, tp := range page.Topics {
				tv := topic{ID: tp.ID, Title: tp.Title, Version: tp.Version, Sensitive: tp.Sensitive, Repo: tp.Repo, Machine: tp.Machine,
					UpdatedAt: tp.UpdatedAt.UTC().Format(time.RFC3339), URL: t.kbDocURL(tp.ID), Lines: tp.Lines, LinesLeftOut: tp.LinesLeftOut}
				if tp.ChatID != 0 {
					tv.ChatID = &tp.ChatID
				}
				topics = append(topics, tv)
			}
			return map[string]any{"paused": page.Paused, "topics": topics, "next_offset": page.NextOffset, "rules": kbReviewRules}, nil
		}))
}

func addKBMemoryApply(s *mcp.Server, t *toolset) {
	addTool(s, t, &mcp.Tool{Name: "kb_memory_apply", Title: "Apply the memory check the user agreed to", Annotations: destructive,
		Description: "Make, all at once, the memory changes the user agreed to after kb_memory_review: remove_line, rewrite_line, merge_lines, mark_outdated (needs a later dated line as evidence) or merge_topics. Each names the topic id, title and version and the lines exactly as read; if any of them changed since, nothing is applied (kb_memory_changed: read again). The user approves the whole list on their device first. Give the user undo_url: it takes the whole batch back within 24 hours."},
		kbRun(t, true, func(ctx context.Context, v kb.Viewer, in kbMemoryApplyInput) (any, error) {
			if len(in.Changes) == 0 || len(in.Changes) > kb.MaxReviewChanges {
				return nil, invalidArg("invalid_arguments: changes must hold 1 to %d changes", kb.MaxReviewChanges)
			}
			changes := make([]kb.ReviewChange, 0, len(in.Changes))
			for _, c := range in.Changes {
				evidence := make([]kb.LineRef, 0, len(c.Evidence))
				for _, e := range c.Evidence {
					evidence = append(evidence, kb.LineRef(e))
				}
				var scope *kb.MemoryScope
				if c.Scope != nil {
					scope = &kb.MemoryScope{Repo: c.Scope.Repo, Machine: c.Scope.Machine}
				}
				changes = append(changes, kb.ReviewChange{Scope: scope,
					Kind: c.Kind, TopicID: c.TopicID, Topic: c.Topic, Version: c.Version, Lines: c.Lines, Before: c.Before, After: c.After,
					SourceTopicID: c.SourceTopicID, SourceTopic: c.SourceTopic, SourceVersion: c.SourceVersion, Reason: c.Reason, Evidence: evidence,
				})
			}
			opID, err := kbOpID(in.OpID)
			if err != nil {
				return nil, err
			}
			done, err := t.h.cfg.KB.ApplyMemoryReview(ctx, v, changes, opID)
			if err != nil {
				return nil, err
			}
			type topic struct {
				ID      string `json:"id"`
				Title   string `json:"title"`
				Version int    `json:"version"`
				URL     string `json:"url"`
			}
			list := func(docs []kb.Document) []topic {
				out := make([]topic, 0, len(docs))
				for _, d := range docs {
					out = append(out, topic{ID: d.ID, Title: d.Title, Version: d.Version, URL: t.kbDocURL(d.ID)})
				}
				return out
			}
			out := map[string]any{"applied": true, "changes": done.Changes, "written": list(done.Written), "trashed": list(done.Trashed)}
			switch {
			case done.UndoToken != "":
				out["undo_url"] = t.kbReviewUndoURL(done.UndoToken)
				out["undo_expires_at"] = done.UndoExpiresAt.UTC().Format(time.RFC3339)
			case len(done.Written)+len(done.Trashed) > 0:
				// A retry answered from the first call's result: its token
				// went with the first answer only.
				out["undo_url"] = t.h.webOrigin + "/kb/memory"
				out["undo_note"] = "This answers a retry of a call that already applied the changes; its one-click undo link went with the first answer. The user can fix the topics on the memory page."
			}
			return out, nil
		}))
}

type kbMemorySyncInput struct {
	Machine   string   `json:"machine" jsonschema:"this machine's name, lower-case letters, digits and hyphens"`
	Tools     []string `json:"tools,omitempty" jsonschema:"the AI tools this machine syncs: claude, codex, antigravity"`
	Stage     string   `json:"stage" jsonschema:"seen, harvest, render or consolidate"`
	Count     int      `json:"count,omitempty" jsonschema:"facts sent (harvest), topics written (render) or changes made (consolidate)"`
	Error     string   `json:"error,omitempty" jsonschema:"a short code when the stage failed"`
	WantLease bool     `json:"want_lease,omitempty" jsonschema:"ask for the lease to tidy the memory (or to keep it)"`
	// A report is not kept to answer a retry (sending it twice only records
	// the same stage twice); op_id is checked like every write's.
	kbWriteRef
}

// addKBMemorySyncReport is for tunelo's memory sync (ADR 0040), never for a
// session's AI: tunelo offers it in no group.
func addKBMemorySyncReport(s *mcp.Server, t *toolset) {
	addTool(s, t, &mcp.Tool{Name: "kb_memory_sync_report", Title: "Report this machine's memory sync", Annotations: additive,
		Description: "For tunelo's memory sync only: record what this machine did in one stage (counts only) and, with want_lease, ask for the lease that lets one machine at a time tidy the memory."},
		kbRun(t, true, func(ctx context.Context, v kb.Viewer, in kbMemorySyncInput) (any, error) {
			if _, err := kbOpID(in.OpID); err != nil {
				return nil, err
			}
			return t.h.cfg.KB.ReportMemorySync(ctx, v, kb.MemorySyncReport{
				Machine: in.Machine, Tools: in.Tools, Stage: in.Stage, Count: in.Count, Error: in.Error, WantLease: in.WantLease,
			})
		}))
}
