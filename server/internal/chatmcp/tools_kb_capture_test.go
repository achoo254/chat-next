package chatmcp

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"

	"app.local/server/internal/auth"
	"app.local/server/internal/kb"
	"app.local/server/internal/store"
	"github.com/modelcontextprotocol/go-sdk/mcp"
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

// machineClient is a tunelo-agent client acting for e.owner.
func (e *kbEnv) machineClient() *mcp.ClientSession {
	e.t.Helper()
	return connectClient(e.t, e.h, caller{
		token: auth.AccessToken{Subject: "acc_" + strings.Repeat("x", int(e.owner)), ClientID: tuneloAgentClientID, Scopes: []string{ScopeKBRead, ScopeKBWrite}},
		user:  store.User{ID: e.owner}, hasAccount: true,
	})
}

var machineTools = []string{"kb_capture_classify", "kb_capture_list", "kb_capture_note", "kb_capture_topic_art", "kb_capture_trash", "kb_capture_update",
	"kb_kit_machine_report", "kb_kit_publish_claim", "kb_kit_publish_done", "kb_kit_review_put", "kb_kit_review_queue", "kb_rules_put", "kb_rules_read"}

// The machine's tools manage the owner's documents: no other client is
// offered them or may call them; each write needs an op_id and a retry
// writes once; the Advisor's classification yields to the owner's; changes
// share a cap of their own.
func TestKBMachineTools(t *testing.T) {
	e := newKBEnv(t, toChat...)
	ctx := context.Background()
	other := e.client(e.owner, ScopeKBRead, ScopeKBWrite)
	names := toolNames(t, other)
	for _, tool := range machineTools {
		if slices.Contains(names, tool) {
			t.Fatalf("another client is offered %s", tool)
		}
	}
	machine := e.machineClient()
	for _, tool := range machineTools {
		if !slices.Contains(toolNames(t, machine), tool) {
			t.Fatalf("the machine is not offered %s", tool)
		}
	}

	captured, text := mustCall(t, machine, "kb_capture_note", map[string]any{
		"title": "Ceph đầy OSD", "markdown": "> [!TLDR]\n> Thêm OSD.", "origin": "ai_session", "confidence": 0.7, "op_id": "op-c1",
		"tags": []string{"Hạ tầng / Ceph"}, "classification": "confidential",
		"classification_meta": map[string]any{"probabilities": map[string]any{"public": 0, "normal": 0.4, "confidential": 0.6}, "verdict": "unsure"},
	})
	doc, _ := captured["document"].(map[string]any)
	id, _ := doc["id"].(string)
	if doc["classification"] != "confidential" || !strings.Contains(text, `"tags":["Hạ tầng/Ceph"]`) {
		t.Fatalf("capture %s", text)
	}
	wantToolError(t, machine, "kb_capture_note", map[string]any{"title": "x", "markdown": "y", "origin": "ai_chat", "confidence": 0.5,
		"op_id": "op-c2", "classification_meta": map[string]any{"probabilities": map[string]any{"public": 0, "normal": 1, "confidential": 0}, "verdict": "unsure"}},
		"classification_meta needs classification")

	upd := map[string]any{"id": id, "markdown": "> [!TLDR]\n> Thêm OSD.\n\nKiểm tra trước.", "tags": []string{"Hạ tầng/Ceph", "Vận hành"}, "op_id": "op-u1"}
	if out, text := mustCall(t, machine, "kb_capture_update", upd); out["version"] != float64(2) {
		t.Fatalf("update %s", text)
	}
	if out, text := mustCall(t, machine, "kb_capture_update", upd); out["version"] != float64(2) {
		t.Fatalf("update retry %s", text)
	}
	delete(upd, "op_id")
	wantToolError(t, machine, "kb_capture_update", upd, "op_id is required")
	wantToolError(t, machine, "kb_capture_update", map[string]any{"id": "00000000-0000-4000-8000-0000000000aa", "title": "x", "op_id": "op-u2"}, "kb_not_found")

	cls := map[string]any{"id": id, "classification": "normal", "op_id": "op-k1",
		"classification_meta": map[string]any{"probabilities": map[string]any{"public": 0.1, "normal": 0.8, "confidential": 0.1}, "verdict": "confident"}}
	if out, text := mustCall(t, machine, "kb_capture_classify", cls); out["applied"] != true || out["classification"] != "normal" {
		t.Fatalf("classify %s", text)
	}
	if _, err := e.kb.SetClassification(ctx, kb.Viewer{UserID: e.owner}, id, kb.ClassPublic, ""); err != nil {
		t.Fatal(err)
	}
	cls["op_id"], cls["classification"] = "op-k2", "confidential"
	if out, text := mustCall(t, machine, "kb_capture_classify", cls); out["applied"] != false || out["reason"] != "owner_set" || out["classification"] != "public" {
		t.Fatalf("classify over the owner %s", text)
	}

	list, text := mustCall(t, machine, "kb_capture_list", map[string]any{"limit": 10})
	docs, _ := list["documents"].([]any)
	if len(docs) != 1 || list["next_offset"] != nil {
		t.Fatalf("list %s", text)
	}
	if row, _ := docs[0].(map[string]any); !strings.HasPrefix(fmt.Sprint(row["excerpt"]), "> [!TLDR]") || row["classification_by"] != "owner" {
		t.Fatalf("list row %s", text)
	}
	wantToolError(t, machine, "kb_capture_list", map[string]any{"limit": 101}, "kb_invalid")

	if out, text := mustCall(t, machine, "kb_capture_topic_art", map[string]any{"branch": "Hạ tầng", "crystal": "networking"}); out["saved"] != true ||
		!strings.Contains(text, `"topic_art":[{"branch":"Hạ tầng","crystal":"networking"}]`) {
		t.Fatalf("topic art %s", text)
	}

	// Trashing is logged (the kb package tests it with a privacy log); a
	// shared document is refused before anything is written.
	me := kb.Viewer{UserID: e.owner}
	if _, err := e.kb.SetPublication(ctx, me, id, true, false, ""); err != nil {
		t.Fatal(err)
	}
	wantToolError(t, machine, "kb_capture_trash", map[string]any{"id": id, "reason": "rỗng", "op_id": "op-t2"}, "kb_shared")
	wantToolError(t, machine, "kb_capture_update", map[string]any{"id": id, "title": "Khác", "op_id": "op-u3"}, "kb_shared")

	// Past the cap of changes (three made above).
	spare, err := e.kb.CreateDocument(ctx, me, kb.NewDocument{Title: "Bài", Markdown: "x", Kind: "note", Lang: "vi"}, "")
	if err != nil {
		t.Fatal(err)
	}
	for i := 3; i < kb.MaxMachineChangesPerDay; i++ {
		if _, err := e.kb.CaptureClassify(ctx, me, spare.ID, kb.AdvisorClass{Classification: kb.ClassNormal}, fmt.Sprintf("op-seed-%d", i)); err != nil {
			t.Fatalf("change %d: %v", i, err)
		}
	}
	wantToolError(t, machine, "kb_capture_update", map[string]any{"id": spare.ID, "title": "Khác", "op_id": "op-u4"}, "kb_capture_cap")
}
