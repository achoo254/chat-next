package chatmcp

import (
	"strings"
	"testing"

	"app.local/server/internal/auth"
	"app.local/server/internal/store"
)

// Only the owner's tunelo machine captures: the same call from any other
// client is refused before anything is written; from the machine it saves at
// once, without a confirm_token, into «AI ghi» with its origin.
func TestKBCaptureNote(t *testing.T) {
	e := newKBEnv(t)
	args := map[string]any{
		"title": "Pool Postgres bị đầy", "markdown": "> [!TLDR]\n> Tăng pool.", "origin": "ai_session",
		"origin_ref": "session:0f1e2d3c", "ai_model": "claude-sonnet-5-5", "confidence": 0.8, "op_id": "op-cap",
	}

	other := e.client(e.owner, ScopeKBRead, ScopeKBWrite)
	if _, text, failed := callTool(t, other, "kb_capture_note", args); !failed || !strings.Contains(text, "kb_capture_not_machine") {
		t.Fatalf("another client: failed=%v %s", failed, text)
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

	bad := map[string]any{"title": "Bài", "markdown": "x", "origin": "human", "confidence": 0.5}
	if _, text, failed := callTool(t, machine, "kb_capture_note", bad); !failed || !strings.Contains(text, "origin") {
		t.Fatalf("origin human: failed=%v %s", failed, text)
	}
}
