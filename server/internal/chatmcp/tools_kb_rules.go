package chatmcp

import (
	"context"
	"time"

	"app.local/server/internal/kb"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// The AI rules sync of the owner's tunelo machines (ADR 0047): read every
// rule, and send back one a machine's user added, changed or removed. Only a
// tunelo-agent token is offered them; they are in no AI session's group.

type kbRulesReadInput struct{}

type kbRuleItem struct {
	Name      string `json:"name"`
	Body      string `json:"body,omitempty"`
	Version   int    `json:"version"`
	Deleted   bool   `json:"deleted,omitempty"`
	UpdatedBy string `json:"updated_by"`
	UpdatedAt string `json:"updated_at"`
}

func ruleItem(r kb.AIRule) kbRuleItem {
	return kbRuleItem{Name: r.Name, Body: r.Body, Version: r.Version, Deleted: r.Deleted, UpdatedBy: r.UpdatedBy, UpdatedAt: r.UpdatedAt.UTC().Format(time.RFC3339Nano)}
}

func addKBRulesRead(s *mcp.Server, t *toolset) {
	addMachineTool(s, t, &mcp.Tool{Name: "kb_rules_read", Title: "Read the owner's AI rules", Annotations: readOnly,
		Description: "For the owner's tunelo machine only, never for an AI session: every AI rule file of the owner (name, body, version, updated_by, updated_at), removed ones included (deleted, without body), by name."},
		false, func(ctx context.Context, v kb.Viewer, _ kbRulesReadInput) (any, error) {
			rules, err := t.h.cfg.KB.ListAIRules(ctx, v)
			if err != nil {
				return nil, err
			}
			items := make([]kbRuleItem, len(rules))
			for i, r := range rules {
				items[i] = ruleItem(r)
			}
			return map[string]any{"rules": items}, nil
		})
}

type kbRulesPutInput struct {
	Machine     string `json:"machine" jsonschema:"the machine that made the change, as the memory sync names it"`
	Name        string `json:"name" jsonschema:"the rule's file name: lower case, ending in .md"`
	Body        string `json:"body,omitempty" jsonschema:"the rule's new text, at most 64 KiB; not with delete"`
	Delete      bool   `json:"delete,omitempty" jsonschema:"remove the rule on every machine"`
	BaseVersion int    `json:"base_version" jsonschema:"the version this machine read; 0 for a rule it never saw"`
	kbWriteRef
}

func addKBRulesPut(s *mcp.Server, t *toolset) {
	addMachineTool(s, t, &mcp.Tool{Name: "kb_rules_put", Title: "Keep a change of one AI rule", Annotations: destructive,
		Description: "For the owner's tunelo machine only, never for an AI session: adds, changes or removes (delete) one AI rule file of the owner, which every machine then writes. base_version is the version read: a rule changed since is refused (kb_rule_changed; read again). A text holding a secret is refused (kb_secret_detected). op_id is required."},
		true, func(ctx context.Context, v kb.Viewer, in kbRulesPutInput) (any, error) {
			opID, err := machineOpID(in.OpID)
			if err != nil {
				return nil, err
			}
			r, err := t.h.cfg.KB.PutAIRule(ctx, v, kb.AIRulePut{Machine: in.Machine, Name: in.Name, Body: in.Body, Delete: in.Delete, BaseVersion: in.BaseVersion}, opID)
			if err != nil {
				return nil, err
			}
			return map[string]any{"rule": ruleItem(r)}, nil
		})
}
