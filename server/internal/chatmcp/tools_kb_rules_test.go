package chatmcp

import (
	"slices"
	"strings"
	"testing"
)

// The AI rules go between the owner's machines: only a tunelo machine reads
// or writes them; a change names the version it read, so a machine never
// overwrites another's change unseen; a removed rule stays listed as
// removed; a secret is refused.
func TestKBRules(t *testing.T) {
	e := newKBEnv(t, toChat...)
	for _, tool := range []string{"kb_rules_read", "kb_rules_put"} {
		if slices.Contains(toolNames(t, e.client(e.owner, ScopeKBRead, ScopeKBWrite)), tool) {
			t.Fatalf("another client is offered %s", tool)
		}
	}
	machine := e.machineClient()
	rule := func(out map[string]any) map[string]any { r, _ := out["rule"].(map[string]any); return r }

	put := map[string]any{"machine": "mac", "name": "deps.md", "body": "# Dependency\n\nÍt thư viện.", "base_version": 0, "op_id": "op-r1"}
	if out, text := mustCall(t, machine, "kb_rules_put", put); rule(out)["version"] != float64(1) || rule(out)["updated_by"] != "mac" {
		t.Fatalf("add: %s", text)
	}
	// A retry with the same op_id writes once.
	if out, text := mustCall(t, machine, "kb_rules_put", put); rule(out)["version"] != float64(1) {
		t.Fatalf("retry: %s", text)
	}
	// Another machine that never saw the rule cannot overwrite it.
	wantToolError(t, machine, "kb_rules_put", map[string]any{"machine": "pc", "name": "deps.md", "body": "khác", "base_version": 0, "op_id": "op-r2"}, "kb_rule_changed")
	if out, text := mustCall(t, machine, "kb_rules_put", map[string]any{"machine": "pc", "name": "deps.md", "body": "Ít thư viện hơn.", "base_version": 1, "op_id": "op-r3"}); rule(out)["version"] != float64(2) {
		t.Fatalf("change: %s", text)
	}
	wantToolError(t, machine, "kb_rules_put", map[string]any{"machine": "mac", "name": "deps.md", "body": "cũ", "base_version": 1, "op_id": "op-r4"}, "kb_rule_changed")
	wantToolError(t, machine, "kb_rules_put", map[string]any{"machine": "mac", "name": "Deps.md", "body": "x", "base_version": 0, "op_id": "op-r5"}, "kb_invalid")
	wantToolError(t, machine, "kb_rules_put", map[string]any{"machine": "mac", "name": "key.md", "body": "password = hunter2hunter2", "base_version": 0, "op_id": "op-r6"}, "kb_secret_detected")
	wantToolError(t, machine, "kb_rules_put", map[string]any{"machine": "mac", "name": "x.md", "body": "x", "base_version": 0}, "op_id is required")

	if out, text := mustCall(t, machine, "kb_rules_put", map[string]any{"machine": "mac", "name": "deps.md", "delete": true, "base_version": 2, "op_id": "op-r7"}); rule(out)["deleted"] != true || rule(out)["version"] != float64(3) {
		t.Fatalf("delete: %s", text)
	}
	out, text := mustCall(t, machine, "kb_rules_read", map[string]any{})
	rules, _ := out["rules"].([]any)
	if len(rules) != 1 {
		t.Fatalf("read: %s", text)
	}
	if r, _ := rules[0].(map[string]any); r["deleted"] != true || r["body"] != nil || strings.Contains(text, "Ít thư viện") {
		t.Fatalf("a removed rule: %s", text)
	}
	// A machine that never saw it may add it again.
	if out, text := mustCall(t, machine, "kb_rules_put", map[string]any{"machine": "pc", "name": "deps.md", "body": "Lại có.", "base_version": 0, "op_id": "op-r8"}); rule(out)["version"] != float64(4) || rule(out)["deleted"] != nil {
		t.Fatalf("again: %s", text)
	}
}
