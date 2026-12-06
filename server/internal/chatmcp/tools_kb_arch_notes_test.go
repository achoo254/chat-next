package chatmcp

import (
	"context"
	"strings"
	"testing"

	"app.local/server/internal/kb"
)

// The reader reads the week's news and keeps its digest and notes as
// documents an AI session then finds with kb_search; no other machine may.
func TestKBArchNotesTools(t *testing.T) {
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
	writer := e.client(e.owner, ScopeKBRead, ScopeKBWrite)
	mustCall(t, writer, "kb_arch_candidates_add", map[string]any{"machine_id": pc, "candidates": []any{map[string]any{"kind": "telegram", "ref": "notes_src", "score": 70}}})
	out, _ := mustCall(t, writer, "kb_arch_reading", map[string]any{"machine_id": pc})
	src := out["candidates"].([]any)[0].(map[string]any)["id"]
	mustCall(t, writer, "kb_arch_decide", map[string]any{"machine_id": pc, "id": src, "decision": "approve", "p": 90})
	mustCall(t, writer, "kb_arch_items_add", map[string]any{"machine_id": pc, "items": []any{map[string]any{"item_key": "tenant-rate-01", "kind": "pattern",
		"title": "Rate limits for many tenants", "summary": "Token buckets per tenant.", "primary_url": "https://blog.example.test/rate",
		"source_id": src, "score": 80, "seen_at": "2026-12-01T03:00:00Z"}}})

	out, text := mustCall(t, writer, "kb_arch_items_recent", map[string]any{"machine_id": pc, "since": "2000-01-01T00:00:00Z"})
	items, _ := out["items"].([]any)
	if len(items) != 1 || !strings.Contains(text, `"primary_url":"https://blog.example.test/rate"`) || !strings.Contains(text, `"first_seen_at":"2026-12-01T03:00:00Z"`) {
		t.Fatalf("recent %s", text)
	}
	wantToolError(t, writer, "kb_arch_items_recent", map[string]any{"machine_id": mac, "since": "2000-01-01T00:00:00Z"}, "kb_arch_not_reader")
	wantToolError(t, writer, "kb_arch_items_recent", map[string]any{"machine_id": pc, "since": "last week"}, "invalid_arguments")
	// until ends the window.
	if out, text = mustCall(t, writer, "kb_arch_items_recent", map[string]any{"machine_id": pc, "since": "2000-01-01T00:00:00Z", "until": "2000-01-08T00:00:00Z"}); len(out["items"].([]any)) != 0 {
		t.Fatalf("recent before until %s", text)
	}

	save := map[string]any{"machine_id": pc, "week": "2026-W49", "op_id": "tunelo:arch-notes-1",
		"digest": map[string]any{"title": "Tóm tắt kiến trúc tuần 2026-W49", "body_md": "> Viết tự động từ nguồn ngoài, chưa kiểm chứng.\n\nTuần này về rate limit."},
		"notes": []any{map[string]any{"key": "rate-limit-per-tenant", "title": "Giới hạn tốc độ theo tenant",
			"body_md": "## Vấn đề\n\nAPI nhiều tenant cần rate limit riêng.\n\n## Giải pháp\n\nToken bucket theo tenant."}}}
	out, text = mustCall(t, writer, "kb_arch_notes_save", save)
	digest, _ := out["digest"].(map[string]any)
	if digest["action"] != "created" || !strings.Contains(text, `"key":"rate-limit-per-tenant"`) {
		t.Fatalf("save %s", text)
	}
	wantToolError(t, writer, "kb_arch_notes_save", map[string]any{"machine_id": mac, "week": "2026-W49",
		"digest": map[string]any{"title": "x", "body_md": "y"}}, "kb_arch_not_reader")
	wantToolError(t, writer, "kb_arch_notes_save", map[string]any{"machine_id": pc, "week": "W49",
		"digest": map[string]any{"title": "x", "body_md": "y"}}, "kb_invalid")

	// The machine reads the note back to update it; no other machine may.
	out, text = mustCall(t, writer, "kb_arch_notes_current", map[string]any{"machine_id": pc})
	if notes, _ := out["notes"].([]any); len(notes) != 1 || !strings.Contains(text, `"key":"rate-limit-per-tenant"`) || !strings.Contains(text, `"links":[]`) {
		t.Fatalf("current %s", text)
	}
	wantToolError(t, writer, "kb_arch_notes_current", map[string]any{"machine_id": mac}, "kb_arch_not_reader")

	// An AI session recalls the note, marked as external data.
	_, text = mustCall(t, writer, "kb_search", map[string]any{"query": "rate limit API nhiều tenant"})
	if !strings.Contains(text, "Giới hạn tốc độ theo tenant") || !strings.Contains(text, `"external":true`) {
		t.Fatalf("search %s", text)
	}
}
