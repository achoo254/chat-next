package chatmcp

import (
	"slices"
	"strings"
	"testing"

	"app.local/server/internal/auth"
	"app.local/server/internal/store"
)

// Only the owner's tunelo machine captures: any other client is never
// offered the tool; the machine saves at once, without a confirm_token, into
// «AI ghi» with its origin, and must name an op_id.
func TestKBCaptureNote(t *testing.T) {
	e := newKBEnv(t, toChat...)
	args := map[string]any{
		"title": "Pool Postgres bị đầy", "markdown": "> [!TLDR]\n> Tăng pool.", "origin": "ai_session",
		"origin_ref": "session:0f1e2d3c", "ai_model": "claude-sonnet-5-5", "confidence": 0.8, "op_id": "op-cap",
	}

	if slices.Contains(toolNames(t, e.client(e.owner, ScopeKBRead, ScopeKBWrite)), "kb_capture_note") {
		t.Fatal("another client is offered kb_capture_note")
	}

	machine := connectClient(t, e.h, caller{
		token: auth.AccessToken{Subject: "acc_" + strings.Repeat("x", int(e.owner)), ClientID: tuneloAgentClientID, Scopes: []string{ScopeKBRead, ScopeKBWrite}},
		user:  store.User{ID: e.owner}, hasAccount: true,
	})
	out, text := mustCall(t, machine, "kb_capture_note", args)
	doc, _ := out["document"].(map[string]any)
	space, _ := doc["space"].(map[string]any)
	if out["saved"] != true || doc["origin"] != "ai_session" || doc["visibility"] != "private" || space["name"] != "AI ghi" {
		t.Fatalf("capture: %s", text)
	}

	bad := map[string]any{"title": "Bài", "markdown": "x", "origin": "human", "confidence": 0.5, "op_id": "op-bad"}
	if _, text, failed := callTool(t, machine, "kb_capture_note", bad); !failed || !strings.Contains(text, "origin") {
		t.Fatalf("origin human: failed=%v %s", failed, text)
	}
	noOp := map[string]any{"title": "Bài", "markdown": "x", "origin": "ai_chat", "confidence": 0.5}
	if _, text, failed := callTool(t, machine, "kb_capture_note", noOp); !failed || !strings.Contains(text, "op_id is required") {
		t.Fatalf("no op_id: failed=%v %s", failed, text)
	}
	if _, text, failed := callTool(t, machine, "kb_capture_note", map[string]any{"title": "Pool Postgres bị đầy", "markdown": "khác", "origin": "ai_session", "confidence": 0.8, "op_id": "op-cap"}); !failed || !strings.Contains(text, "kb_op_reused") {
		t.Fatalf("op_id reused with other text: failed=%v %s", failed, text)
	}
}
