package chatmcp

import (
	"context"
	"strings"
	"testing"

	"app.local/server/internal/kb"
)

func TestKBMemoryCheck(t *testing.T) {
	e := newKBEnv(t, toChat...)
	ctx := context.Background()
	cs := e.client(e.owner, ScopeKBRead, ScopeKBWrite)
	mustCall(t, cs, "kb_remember", map[string]any{"topic": "Máy", "fact": "Dùng Mac mini."})
	mustCall(t, cs, "kb_remember", map[string]any{"topic": "Máy", "fact": "Dùng Mac mini."})
	mustCall(t, cs, "kb_remember", map[string]any{"topic": "Đồ uống", "fact": "Thích trà đen."})

	page, text := mustCall(t, cs, "kb_memory_review", map[string]any{"limit": 1})
	onlyChatLinks(t, text)
	if page["rules"] == nil || page["next_offset"] != float64(1) || !strings.Contains(text, "No evidence, no conclusion") {
		t.Fatalf("first page %s", text)
	}
	topics, _ := page["topics"].([]any)
	topic, _ := topics[0].(map[string]any)
	lines, _ := topic["lines"].([]any)
	if topic["title"] != "Máy" || len(lines) != 2 {
		t.Fatalf("topic %s", text)
	}
	l1, _ := lines[0].(map[string]any)
	l2, _ := lines[1].(map[string]any)
	id, version := topic["id"], topic["version"]
	remove := map[string]any{
		"kind": "remove_line", "topic_id": id, "topic": "Máy", "version": version,
		"lines": []any{l1["line"]}, "before": []any{l1["text"]}, "reason": "trùng",
		"evidence": []any{map[string]any{"topic_id": id, "version": version, "line": l2["line"], "text": l2["text"]}},
	}

	// No evidence: no conclusion, nothing written.
	noEvidence := map[string]any{}
	for k, v := range remove {
		noEvidence[k] = v
	}
	delete(noEvidence, "evidence")
	wantToolError(t, cs, "kb_memory_apply", map[string]any{"changes": []any{noEvidence}}, "kb_invalid")

	// A topic at another version than read: nothing is written.
	stale := map[string]any{}
	for k, v := range remove {
		stale[k] = v
	}
	stale["version"] = version.(float64) + 1
	stale["evidence"] = []any{map[string]any{"topic_id": id, "version": stale["version"], "line": l2["line"], "text": l2["text"]}}
	wantToolError(t, cs, "kb_memory_apply", map[string]any{"changes": []any{stale}}, "kb_memory_changed")
	mem, err := e.kb.MemoryForAI(ctx, kb.Viewer{UserID: e.owner}, kb.AIPathMCP, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, tp := range mem.Topics {
		if tp.Title == "Máy" && (tp.Items != 2 || float64(tp.Version) != version) {
			t.Fatalf("Máy changed: %d facts, version %d", tp.Items, tp.Version)
		}
	}
	// The applied batch is made in package kb (it needs the privacy log);
	// its undo link opens the memory page's batch undo.
	ts := &toolset{h: e.h}
	if got := ts.kbReviewUndoURL("t0k"); got != kbWebOrigin+"/kb/memory?undo=t0k&review=1" {
		t.Fatalf("undo url %s", got)
	}
}
