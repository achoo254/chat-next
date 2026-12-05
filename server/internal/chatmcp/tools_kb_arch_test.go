package chatmcp

import (
	"context"
	"strings"
	"testing"

	"app.local/server/internal/kb"
)

// Only the machine the owner chose reads and writes the Architecture menu;
// the Advisor's decision yields to the owner's; the same article from the
// same source twice counts once.
func TestKBArchTools(t *testing.T) {
	e := newKBEnv(t, toChat...)
	ctx := context.Background()
	if err := e.kb.EnableArch(kb.ArchConfig{SessionKey: []byte("test session key of 32 bytes ok!")}); err != nil {
		t.Fatal(err)
	}
	pc, mac := e.intelMachine(e.owner, 1), e.intelMachine(e.owner, 2)
	me := kb.Viewer{UserID: e.owner}
	if _, err := e.kb.SetArchReader(ctx, me, pc, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := e.kb.SetArchKeywords(ctx, me, []string{"rate limit"}, ""); err != nil {
		t.Fatal(err)
	}
	writer := e.client(e.owner, ScopeKBRead, ScopeKBWrite)

	out, text := mustCall(t, writer, "kb_arch_candidates_add", map[string]any{"machine_id": pc, "op_id": "tunelo:cand-1",
		"candidates": []any{map[string]any{"kind": "telegram", "ref": "@arch_one", "title": "Một", "score": 72, "sample_reason": "nhiều bài gốc"},
			map[string]any{"kind": "telegram", "ref": "arch_two", "score": 60}}})
	if out["added"] != float64(2) {
		t.Fatalf("candidates %s", text)
	}
	wantToolError(t, writer, "kb_arch_candidates_add", map[string]any{"machine_id": mac,
		"candidates": []any{map[string]any{"kind": "telegram", "ref": "arch_three", "score": 60}}}, "not_reader")

	out, text = mustCall(t, writer, "kb_arch_reading", map[string]any{"machine_id": pc})
	cands, _ := out["candidates"].([]any)
	sources, _ := out["sources"].([]any)
	if out["reader"] != true || len(cands) != 2 || len(sources) != 0 || !strings.Contains(text, "rate limit") {
		t.Fatalf("reading %s", text)
	}
	first, _ := cands[0].(map[string]any)
	if first["ref"] != "arch_one" || first["score"] != float64(72) || first["ask_count"] != float64(0) || first["decided_by"] != "" {
		t.Fatalf("candidate %v", first)
	}
	one, two := first["id"], cands[1].(map[string]any)["id"]
	if out, text = mustCall(t, writer, "kb_arch_reading", map[string]any{"machine_id": mac}); out["reader"] != false || strings.Contains(text, "arch_one") {
		t.Fatalf("the Mac reads %s", text)
	}

	out, text = mustCall(t, writer, "kb_arch_decide", map[string]any{"machine_id": pc, "id": one, "decision": "approve", "p": 91, "reason": "tốt", "op_id": "tunelo:d-1"})
	if out["applied"] != true || out["state"] != "trial" {
		t.Fatalf("decide %s", text)
	}
	wantToolError(t, writer, "kb_arch_decide", map[string]any{"machine_id": mac, "id": one, "decision": "drop", "p": 50}, "not_reader")
	// The owner rejected the second: the Advisor's approval is ignored.
	if _, err := e.kb.OverrideArchSource(ctx, me, int64(two.(float64)), kb.ArchReject, ""); err != nil {
		t.Fatal(err)
	}
	out, text = mustCall(t, writer, "kb_arch_decide", map[string]any{"machine_id": pc, "id": two, "decision": "approve", "p": 99})
	if out["applied"] != false || out["ignored"] != "owner_decided" || out["state"] != "rejected" {
		t.Fatalf("decide over the owner %s", text)
	}

	out, text = mustCall(t, writer, "kb_arch_reading", map[string]any{"machine_id": pc})
	sources, _ = out["sources"].([]any)
	if len(sources) != 1 {
		t.Fatalf("reading after decisions %s", text)
	}
	src, _ := sources[0].(map[string]any)
	if src["state"] != "trial" || src["read_state"] != "waiting_join" || src["chat_id"] != nil || src["decided_by"] != "advisor" || src["trial_since"] == nil {
		t.Fatalf("source %v", src)
	}
	// Every source in any state is known, the rejected one too, by kind and ref only.
	known, _ := out["known"].([]any)
	if len(known) != 2 || !strings.Contains(text, `"ref":"arch_two"`) {
		t.Fatalf("known %s", text)
	}
	if k, _ := known[1].(map[string]any); len(k) != 2 || k["kind"] != "telegram" {
		t.Fatalf("known source %v", known[1])
	}

	out, text = mustCall(t, writer, "kb_arch_report", map[string]any{"machine_id": pc, "op_id": "tunelo:look-1",
		"sources": []any{map[string]any{"id": one, "cursor": "42", "seen_add": 10, "kept_add": 2, "read_state": "ok"}}})
	if out["updated"] != float64(1) {
		t.Fatalf("report %s", text)
	}
	// The same report sent again after a lost answer counts once.
	mustCall(t, writer, "kb_arch_report", map[string]any{"machine_id": pc, "op_id": "tunelo:look-1",
		"sources": []any{map[string]any{"id": one, "cursor": "42", "seen_add": 10, "kept_add": 2, "read_state": "ok"}}})
	if list, err := e.kb.ArchSources(ctx, me); err != nil || list.Sources[0].Seen != 10 || list.Sources[0].Kept != 2 {
		t.Fatalf("report counted twice %+v %v", list.Sources, err)
	}
	mustCall(t, writer, "kb_arch_report", map[string]any{"machine_id": pc, "sources": []any{}})
	wantToolError(t, writer, "kb_arch_report", map[string]any{"machine_id": mac, "sources": []any{}}, "kb_arch_not_reader")

	item := map[string]any{"item_key": "code-mode-0001", "kind": "pattern", "title": "Code mode", "summary": "Tóm tắt",
		"primary_url": "https://blog.example.test/code-mode", "source_id": one, "social_score": 5, "score": 80, "seen_at": "2026-12-01T03:00:00Z"}
	for _, op := range []string{"tunelo:items-1", "tunelo:items-2"} {
		if _, text = mustCall(t, writer, "kb_arch_items_add", map[string]any{"machine_id": pc, "op_id": op, "items": []any{item}}); !strings.Contains(text, "added") {
			t.Fatalf("items %s", text)
		}
	}
	items, err := e.kb.ListArchItems(ctx, me, kb.ArchItemFilter{})
	if err != nil || len(items) != 1 || items[0].SourceCount != 1 || items[0].Title != "Code mode" {
		t.Fatalf("items %+v %v", items, err)
	}
	// A post without a link to an article is kept, and a long title is cut.
	own := map[string]any{"item_key": "own-post-0001", "kind": "discussion", "title": strings.Repeat("dài ", 80), "summary": "Bài tự viết",
		"source_id": one, "score": 70, "seen_at": "2026-12-01T04:00:00Z"}
	mustCall(t, writer, "kb_arch_items_add", map[string]any{"machine_id": pc, "items": []any{own}})
	if items, err = e.kb.ListArchItems(ctx, me, kb.ArchItemFilter{}); err != nil || len(items) != 2 || items[0].PrimaryURL != "" ||
		items[0].PrimaryHost != "" || len([]rune(items[0].Title)) != 199 {
		t.Fatalf("own post %+v %v", items, err)
	}
	bad := map[string]any{}
	for k, v := range item {
		bad[k] = v
	}
	bad["item_key"] = "x"
	wantToolError(t, writer, "kb_arch_items_add", map[string]any{"machine_id": pc, "items": []any{bad}}, "kb_invalid")

	// Another account's token sees nothing of the owner's.
	other := e.client(e.other, ScopeKBRead, ScopeKBWrite)
	if out, _ := mustCall(t, other, "kb_arch_reading", map[string]any{"machine_id": pc}); out["reader"] != false {
		t.Fatalf("another account reads %v", out)
	}
	wantToolError(t, other, "kb_arch_report", map[string]any{"machine_id": pc}, "kb_arch_not_reader")
}
