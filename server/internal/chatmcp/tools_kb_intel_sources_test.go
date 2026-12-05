package chatmcp

import (
	"bytes"
	"context"
	"strings"
	"testing"

	"app.local/server/internal/kb"
)

// intelMachine registers a live machine of user and returns its id.
func (e *kbEnv) intelMachine(user int64, n byte) int64 {
	e.t.Helper()
	var id int64
	if err := e.st.Pool().QueryRow(context.Background(), `INSERT INTO machines (tenant_id, user_id, name, os, arch, agent_version, public_key, secret_hash)
		VALUES ($1, $2, 'pc', 'linux', 'x64', '3.90.0', $3, $4) RETURNING id`,
		kbTenant, user, bytes.Repeat([]byte{n}, 32), bytes.Repeat([]byte{n + 100}, 32)).Scan(&id); err != nil {
		e.t.Fatal(err)
	}
	return id
}

// Only the machine the owner chose reads and reports; a former local list is
// taken once; nothing of a message is in any answer.
func TestKBIntelSourcesTools(t *testing.T) {
	e := newKBEnv(t, toChat...)
	ctx := context.Background()
	for _, c := range []int64{770001, 770002} {
		e.exec(`INSERT INTO chats (id, tenant_id, type, creator_id) VALUES ($1, $2, 'group', $3)`, c, kbTenant, e.owner)
		e.exec(`INSERT INTO chat_members (chat_id, user_id) VALUES ($1, $2)`, c, e.owner)
	}
	pc, mac := e.intelMachine(e.owner, 1), e.intelMachine(e.owner, 2)
	writer := e.client(e.owner, ScopeKBRead, ScopeKBWrite)

	// No list yet: the PC hands over its own and, holding a key, becomes the reader.
	out, text := mustCall(t, writer, "kb_intel_sources_import", map[string]any{"machine_id": pc, "has_ai": true, "op_id": "tunelo:import-1",
		"sources": []any{map[string]any{"chat_id": 770001, "title": "Tin", "app": "telegram", "seen_seq": 12}}})
	if out["imported"] != float64(1) || out["reader_set"] != true || out["already"] != false {
		t.Fatalf("import %s", text)
	}
	out, text = mustCall(t, writer, "kb_intel_sources_import", map[string]any{"machine_id": mac, "has_ai": true, "op_id": "tunelo:import-2",
		"sources": []any{map[string]any{"chat_id": 770002, "title": "Khác", "app": "telegram"}}})
	if out["already"] != true || out["imported"] != float64(0) {
		t.Fatalf("second import %s", text)
	}

	out, text = mustCall(t, writer, "kb_intel_sources_read", map[string]any{"machine_id": pc})
	sources, _ := out["sources"].([]any)
	if out["reader"] != true || len(sources) != 1 {
		t.Fatalf("read %s", text)
	}
	first, _ := sources[0].(map[string]any)
	if first["chat_id"] != float64(770001) || first["seen_seq"] != float64(12) || first["state"] != "ok" || first["hidden_from_ai"] != false {
		t.Fatalf("source %v", first)
	}
	if out, text = mustCall(t, writer, "kb_intel_sources_read", map[string]any{"machine_id": mac}); out["reader"] != false || strings.Contains(text, "770001") {
		t.Fatalf("the Mac reads %s", text)
	}

	out, text = mustCall(t, writer, "kb_intel_sources_report", map[string]any{"machine_id": pc, "op_id": "tunelo:look-1",
		"sources": []any{map[string]any{"chat_id": 770001, "seen_seq": 30, "state": "ok"}}})
	if out["updated"] != float64(1) {
		t.Fatalf("report %s", text)
	}
	wantToolError(t, writer, "kb_intel_sources_report", map[string]any{"machine_id": mac, "sources": []any{}}, "kb_intel_not_reader")
	wantToolError(t, writer, "kb_intel_sources_report", map[string]any{"machine_id": pc, "sources": []any{map[string]any{"chat_id": 770001, "state": "busy"}}}, "kb_invalid")
	list, err := e.kb.IntelSources(ctx, kb.Viewer{UserID: e.owner})
	if err != nil || len(list.Sources) != 1 || list.Sources[0].SeenSeq == nil || *list.Sources[0].SeenSeq != 30 {
		t.Fatalf("list %+v %v", list, err)
	}

	// Another account's token sees nothing of the owner's.
	other := e.client(e.other, ScopeKBRead, ScopeKBWrite)
	if out, _ := mustCall(t, other, "kb_intel_sources_read", map[string]any{"machine_id": pc}); out["reader"] != false {
		t.Fatalf("another account reads %v", out)
	}
	wantToolError(t, other, "kb_intel_sources_report", map[string]any{"machine_id": pc}, "kb_intel_not_reader")
}
