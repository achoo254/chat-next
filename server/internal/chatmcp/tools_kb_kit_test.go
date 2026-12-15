package chatmcp

import (
	"encoding/base64"
	"slices"
	"strings"
	"testing"
)

// The AI kit goes from an AI session's proposal through a machine's check
// to the marketplace: only a tunelo machine is offered the check and
// publish tools; files go both ways as text or base64, unchanged.
func TestKBKitTools(t *testing.T) {
	e := newKBEnv(t, toChat...)
	session := e.client(e.owner, ScopeKBRead, ScopeKBWrite)
	names := toolNames(t, session)
	for _, tool := range []string{"kb_kit_review_queue", "kb_kit_review_put", "kb_kit_publish_claim", "kb_kit_publish_done", "kb_kit_machine_report"} {
		if slices.Contains(names, tool) {
			t.Fatalf("an AI session is offered %s", tool)
		}
	}
	for _, tool := range []string{"kb_kit_list", "kb_kit_get", "kb_kit_propose", "kb_kit_rollback"} {
		if !slices.Contains(names, tool) {
			t.Fatalf("an AI session is not offered %s", tool)
		}
	}
	if got := toolNames(t, e.client(e.owner, ScopeKBRead)); slices.Contains(got, "kb_kit_propose") || !slices.Contains(got, "kb_kit_get") {
		t.Fatalf("with kb:read only: %v", got)
	}
	machine := e.machineClient()

	icon := []byte{0x89, 'P', 'N', 'G', 0x00, 0xff, 0xfe}
	files := []any{
		map[string]any{"path": ".claude-plugin/plugin.json", "content": `{"name":"demo-tools","description":"Demo"}`},
		map[string]any{"path": "skills/demo/SKILL.md", "content": "---\nname: demo\n---\nLàm thử.\n", "encoding": "utf8"},
		map[string]any{"path": "skills/demo/run.sh", "content": "#!/bin/sh\n", "executable": true},
		map[string]any{"path": "assets/icon.png", "content": base64.StdEncoding.EncodeToString(icon), "encoding": "base64"},
	}
	propose := map[string]any{"name": "demo-tools", "summary": "Thêm skill demo", "files": files, "op_id": "op-kit1"}
	out, text := mustCall(t, session, "kb_kit_propose", propose)
	proposal, _ := out["proposal"].(map[string]any)
	if proposal["status"] != "proposed" || proposal["files"] != float64(4) {
		t.Fatalf("propose: %s", text)
	}
	wantToolError(t, session, "kb_kit_propose", map[string]any{"name": "demo-tools", "base_version": "1.0.0", "summary": "x", "files": files}, "kb_kit_changed")
	wantToolError(t, session, "kb_kit_propose", map[string]any{"name": "demo-tools", "summary": "x", "files": []any{
		map[string]any{"path": "a.bin", "content": "%%%", "encoding": "base64"}}}, "not base64")
	wantToolError(t, session, "kb_kit_propose", map[string]any{"name": "demo-tools", "summary": "x", "files": []any{
		map[string]any{"path": ".claude-plugin/plugin.json", "content": `{"name":"demo-tools"}`},
		map[string]any{"path": "x.md", "content": "password = hunter2hunter2"}}}, "kb_secret_detected")

	out, text = mustCall(t, machine, "kb_kit_review_queue", map[string]any{})
	queue, _ := out["proposals"].([]any)
	if len(queue) != 1 || !strings.Contains(text, base64.StdEncoding.EncodeToString(icon)) {
		t.Fatalf("queue: %s", text)
	}
	item, _ := queue[0].(map[string]any)
	id := item["version"].(map[string]any)["id"]
	review := map[string]any{"id": id, "machine": "mac-1", "report": map[string]any{"validate": "ok"}, "outcome": "approve",
		"jev": map[string]any{"verdict": "confident"}, "op_id": "op-kit2"}
	if out, text := mustCall(t, machine, "kb_kit_review_put", review); out["version"].(map[string]any)["version"] != "1.0.0" {
		t.Fatalf("review: %s", text)
	}
	delete(review, "op_id")
	wantToolError(t, machine, "kb_kit_review_put", review, "op_id is required")
	review["op_id"] = "op-kit3"
	wantToolError(t, machine, "kb_kit_review_put", review, "kb_kit_not_pending")

	out, text = mustCall(t, session, "kb_kit_get", map[string]any{"name": "demo-tools"})
	got := map[string]map[string]any{}
	for _, f := range out["files"].([]any) {
		m := f.(map[string]any)
		got[m["path"].(string)] = m
	}
	if png := got["assets/icon.png"]; png["encoding"] != "base64" || png["content"] != base64.StdEncoding.EncodeToString(icon) {
		t.Fatalf("the binary file: %s", text)
	}
	if md := got["skills/demo/SKILL.md"]; md["encoding"] != "utf8" || md["content"] != "---\nname: demo\n---\nLàm thử.\n" || got["skills/demo/run.sh"]["executable"] != true {
		t.Fatalf("the text files: %s", text)
	}
	if !strings.Contains(got[".claude-plugin/plugin.json"]["content"].(string), `"version": "1.0.0"`) {
		t.Fatalf("the manifest: %s", text)
	}
	wantToolError(t, session, "kb_kit_get", map[string]any{"name": "none-here"}, "kb_not_found")
	if out, text := mustCall(t, session, "kb_kit_list", map[string]any{}); !strings.Contains(text, `"latest_version":"1.0.0"`) || out["plugins"] == nil {
		t.Fatalf("list: %s", text)
	}
	if _, text := mustCall(t, session, "kb_kit_list", map[string]any{"name": "demo-tools"}); !strings.Contains(text, `"versions":[`) {
		t.Fatalf("history: %s", text)
	}

	out, text = mustCall(t, machine, "kb_kit_publish_claim", map[string]any{"machine": "mac-1"})
	plugins, _ := out["plugins"].([]any)
	if out["lease"] != true || len(plugins) != 1 || len(plugins[0].(map[string]any)["files"].([]any)) != 4 {
		t.Fatalf("claim: %s", text)
	}
	done := map[string]any{"machine": "pc-1", "commit": "abc1234", "versions": []any{map[string]any{"name": "demo-tools", "version": "1.0.0"}}, "op_id": "op-kit4"}
	wantToolError(t, machine, "kb_kit_publish_done", done, "kb_kit_not_publisher")
	done["machine"], done["op_id"] = "mac-1", "op-kit5"
	if out, text := mustCall(t, machine, "kb_kit_publish_done", done); out["published"] != float64(1) {
		t.Fatalf("done: %s", text)
	}
	if _, text := mustCall(t, machine, "kb_kit_machine_report", map[string]any{"machine": "mac-1", "report": map[string]any{"plugins": []any{"demo-tools@1.0.0"}}}); !strings.Contains(text, "ok") {
		t.Fatalf("report: %s", text)
	}

	// A second approved version, then back to the first.
	mustCall(t, session, "kb_kit_propose", map[string]any{"name": "demo-tools", "base_version": "1.0.0", "summary": "Đổi", "files": files[:2], "op_id": "op-kit6"})
	out, _ = mustCall(t, machine, "kb_kit_review_queue", map[string]any{"limit": 1})
	id = out["proposals"].([]any)[0].(map[string]any)["version"].(map[string]any)["id"]
	mustCall(t, machine, "kb_kit_review_put", map[string]any{"id": id, "machine": "mac-1", "report": map[string]any{}, "outcome": "approve", "jev": map[string]any{}, "op_id": "op-kit7"})
	if out, text := mustCall(t, session, "kb_kit_rollback", map[string]any{"name": "demo-tools", "to_version": "1.0.0", "op_id": "op-kit8"}); out["version"].(map[string]any)["version"] != "1.0.2" {
		t.Fatalf("rollback: %s", text)
	}
	if out, text := mustCall(t, session, "kb_kit_get", map[string]any{"name": "demo-tools"}); len(out["files"].([]any)) != 4 {
		t.Fatalf("after the rollback: %s", text)
	}
}
