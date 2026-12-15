package chatmcp

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"unicode/utf8"

	"app.local/server/internal/kb"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// The AI kit (ADR 0050): the owner's Claude Code plugins, with every
// version. An AI session lists and reads them, proposes a whole plugin as
// its next version and rolls one back; the owner's tunelo machines check
// proposals, publish approved versions into the owner's marketplace and say
// what they run. The machine tools are offered to a tunelo-agent token
// only; the server never holds a GitHub key.

// kbKitFileArg is one file of a plugin, as a tool takes or gives it.
type kbKitFileArg struct {
	Path       string `json:"path" jsonschema:"relative to the plugin's root, with / between parts, such as skills/deploy/SKILL.md"`
	Content    string `json:"content" jsonschema:"the file's content, as encoding says"`
	Encoding   string `json:"encoding,omitempty" jsonschema:"utf8 (default) for text, base64 for any other bytes"`
	Executable bool   `json:"executable,omitempty" jsonschema:"a script the plugin runs (mode 0755)"`
}

func kitFilesOut(files []kb.AIKitFile) []kbKitFileArg {
	out := make([]kbKitFileArg, len(files))
	for i, f := range files {
		out[i] = kbKitFileArg{Path: f.Path, Content: string(f.Content), Encoding: "utf8", Executable: f.Executable}
		if !utf8.Valid(f.Content) {
			out[i].Content, out[i].Encoding = base64.StdEncoding.EncodeToString(f.Content), "base64"
		}
	}
	return out
}

func kitFilesIn(files []kbKitFileArg) ([]kb.AIKitFile, error) {
	out := make([]kb.AIKitFile, len(files))
	for i, f := range files {
		out[i] = kb.AIKitFile{Path: f.Path, Content: []byte(f.Content), Executable: f.Executable}
		switch f.Encoding {
		case "", "utf8":
		case "base64":
			b, err := base64.StdEncoding.DecodeString(f.Content)
			if err != nil {
				return nil, invalidArg("invalid_arguments: %s: content is not base64", f.Path)
			}
			out[i].Content = b
		default:
			return nil, invalidArg("invalid_arguments: %s: encoding must be utf8 or base64", f.Path)
		}
	}
	return out, nil
}

// kitBundleOut is a version with its files as the tools give them.
func kitBundleOut(b kb.AIKitBundle) map[string]any {
	return map[string]any{"version": b.AIKitVersion, "scope": b.Scope, "repo": b.Repo, "files": kitFilesOut(b.FileList)}
}

// kitObject is a free-form JSON object a machine sends (a report of its
// checks, Jev's answer): its shape belongs to the machine, kb bounds it.
type kitObject = map[string]any

func kitRaw(obj kitObject, field string) (json.RawMessage, error) {
	if obj == nil {
		return nil, nil
	}
	raw, err := json.Marshal(obj)
	if err != nil {
		return nil, invalidArg("invalid_arguments: %s: %v", field, err)
	}
	return raw, nil
}

// ------------------------------------------------------------ AI session tools

type kbKitListInput struct {
	Name string `json:"name,omitempty" jsonschema:"a plugin's name: list its versions and proposals instead of every plugin"`
}

func addKBKitList(s *mcp.Server, t *toolset) {
	addTool(s, t, &mcp.Tool{Name: "kb_kit_list", Title: "List the owner's AI kit plugins", Annotations: readOnly,
		Description: "The owner's Claude Code plugins kept in the knowledge base (the AI kit): name, scope (global, or repo with its repo as host/owner/name), description, latest_version (the latest approved), latest_status (approved or published), pending (proposals waiting) and deleted. With name: that plugin's versions and proposals, newest first (status proposed, rejected with its reason, approved or published; no files). Read a version's files with kb_kit_get."},
		kbRun(t, false, func(ctx context.Context, v kb.Viewer, in kbKitListInput) (any, error) {
			if in.Name != "" {
				versions, err := t.h.cfg.KB.AIKitHistory(ctx, v, in.Name)
				if err != nil {
					return nil, err
				}
				return map[string]any{"name": in.Name, "versions": versions}, nil
			}
			plugins, err := t.h.cfg.KB.ListAIKit(ctx, v)
			if err != nil {
				return nil, err
			}
			return map[string]any{"plugins": plugins}, nil
		}))
}

type kbKitGetInput struct {
	Name    string `json:"name" jsonschema:"the plugin's name"`
	Version string `json:"version,omitempty" jsonschema:"an approved version x.y.z; empty for the latest"`
}

func addKBKitGet(s *mcp.Server, t *toolset) {
	addTool(s, t, &mcp.Tool{Name: "kb_kit_get", Title: "Read one version of an AI kit plugin", Annotations: readOnly,
		Description: "Every file of one approved version of the owner's plugin (the latest when version is empty): files as {path, content, encoding, executable}, encoding utf8 for text and base64 for other bytes. Start an edit from the latest version and send its number as base_version to kb_kit_propose. kb_not_found when the plugin or version does not exist."},
		kbRun(t, false, func(ctx context.Context, v kb.Viewer, in kbKitGetInput) (any, error) {
			b, err := t.h.cfg.KB.GetAIKitVersion(ctx, v, in.Name, in.Version)
			if err != nil {
				return nil, err
			}
			return kitBundleOut(b), nil
		}))
}

type kbKitProposeInput struct {
	Machine     string         `json:"machine,omitempty" jsonschema:"the machine this session runs on, as the memory sync names it; empty: session"`
	Name        string         `json:"name" jsonschema:"the plugin's name: lower-case letters, digits and hyphens, the name in .claude-plugin/plugin.json"`
	Scope       string         `json:"scope,omitempty" jsonschema:"global (every repository) or repo (one repository); only for a new plugin, an existing one keeps its own"`
	Repo        string         `json:"repo,omitempty" jsonschema:"for scope repo: the repository's remote as host/owner/name, lower case"`
	BaseVersion string         `json:"base_version,omitempty" jsonschema:"the latest_version the edit started from; empty for a new plugin"`
	Bump        string         `json:"bump,omitempty" jsonschema:"patch (default), minor (new behaviour) or major (changed behaviour)"`
	Summary     string         `json:"summary" jsonschema:"what changed and why, one paragraph, at most 2000 characters"`
	Files       []kbKitFileArg `json:"files" jsonschema:"every file of the plugin, not only the changed ones; .claude-plugin/plugin.json included"`
	kbWriteRef
}

func addKBKitPropose(s *mcp.Server, t *toolset) {
	addTool(s, t, &mcp.Tool{Name: "kb_kit_propose", Title: "Propose a new version of an AI kit plugin", Annotations: additive,
		Description: "Sends the whole plugin (every file, at most 300, 2 MiB compressed; this call itself at most 1 MiB) as a proposal of its next version, after editing and trying it in a working copy. It needs .claude-plugin/plugin.json naming the plugin; the server sets its version when approving. Nothing ships yet: one of the owner's tunelo machines checks it and Jev, or the owner, decides; kb_kit_list shows the outcome. base_version must be the plugin's latest_version (empty for a new plugin), else kb_kit_changed (read it again with kb_kit_get and redo the edit). A text holding a secret is refused (kb_secret_detected): plugins read secrets at run time, never hold them. Send the same op_id when retrying."},
		kbRun(t, true, func(ctx context.Context, v kb.Viewer, in kbKitProposeInput) (any, error) {
			files, err := kitFilesIn(in.Files)
			if err != nil {
				return nil, err
			}
			opID, err := kbOpID(in.OpID)
			if err != nil {
				return nil, err
			}
			p, err := t.h.cfg.KB.ProposeAIKit(ctx, v, kb.AIKitPropose{ProposedBy: in.Machine, Name: in.Name, Scope: in.Scope, Repo: in.Repo,
				BaseVersion: in.BaseVersion, Bump: in.Bump, Summary: in.Summary, Files: files}, opID)
			if err != nil {
				return nil, err
			}
			return map[string]any{"proposal": p}, nil
		}))
}

type kbKitRollbackInput struct {
	Machine   string `json:"machine,omitempty" jsonschema:"the machine this session runs on; empty: session"`
	Name      string `json:"name" jsonschema:"the plugin's name"`
	ToVersion string `json:"to_version" jsonschema:"the older approved version x.y.z whose files come back"`
	kbWriteRef
}

func addKBKitRollback(s *mcp.Server, t *toolset) {
	addTool(s, t, &mcp.Tool{Name: "kb_kit_rollback", Title: "Roll an AI kit plugin back to an older version", Annotations: additive,
		Description: "Only when the owner asks: approves at once a new version (one patch after the latest) holding the files of the older approved version to_version; no history is lost and every machine installs it after the next publish. Proposals waiting on the old latest are superseded. kb_not_found when the plugin or version does not exist. Send the same op_id when retrying."},
		kbRun(t, true, func(ctx context.Context, v kb.Viewer, in kbKitRollbackInput) (any, error) {
			opID, err := kbOpID(in.OpID)
			if err != nil {
				return nil, err
			}
			ver, err := t.h.cfg.KB.RollbackAIKit(ctx, v, kb.AIKitRollback{ProposedBy: in.Machine, Name: in.Name, ToVersion: in.ToVersion}, opID)
			if err != nil {
				return nil, err
			}
			return map[string]any{"version": ver}, nil
		}))
}

// ------------------------------------------------------------ machine tools

type kbKitReviewQueueInput struct {
	Limit int `json:"limit,omitempty" jsonschema:"1 to 10; 0 means 3"`
}

func addKBKitReviewQueue(s *mcp.Server, t *toolset) {
	addMachineTool(s, t, &mcp.Tool{Name: "kb_kit_review_queue", Title: "Read the AI kit proposals to check", Annotations: readOnly,
		Description: "For the owner's tunelo machine only, never for an AI session: the plugin proposals no machine checked yet, the oldest first, each with its plugin's scope and repo and every file ({path, content, encoding, executable}). Check each, then send the outcome with kb_kit_review_put."},
		false, func(ctx context.Context, v kb.Viewer, in kbKitReviewQueueInput) (any, error) {
			limit := in.Limit
			if limit == 0 {
				limit = 3
			}
			queue, err := t.h.cfg.KB.AIKitReviewQueue(ctx, v, limit)
			if err != nil {
				return nil, err
			}
			out := make([]map[string]any, len(queue))
			for i, b := range queue {
				out[i] = kitBundleOut(b)
			}
			return map[string]any{"proposals": out}, nil
		})
}

type kbKitReviewPutInput struct {
	ID      int64     `json:"id" jsonschema:"the proposal's id"`
	Machine string    `json:"machine" jsonschema:"the machine that checked it, as the memory sync names it"`
	Report  kitObject `json:"report" jsonschema:"the result of each check, a JSON object of at most 64 KiB naming no secret"`
	Outcome string    `json:"outcome" jsonschema:"approve (every check passed and Jev is sure), reject (a check failed, or Jev is sure it must not ship) or wait (every check passed, Jev unsure: the owner decides)"`
	Jev     kitObject `json:"jev,omitempty" jsonschema:"Jev's answer (probabilities, verdict); required unless rejecting on a failed check"`
	Reason  string    `json:"reason,omitempty" jsonschema:"why, at most 1000 characters; required with reject"`
	kbWriteRef
}

func addKBKitReviewPut(s *mcp.Server, t *toolset) {
	addMachineTool(s, t, &mcp.Tool{Name: "kb_kit_review_put", Title: "Keep a machine's check of an AI kit proposal", Annotations: destructive,
		Description: "For the owner's tunelo machine only, never for an AI session: keeps the outcome of checking one proposal. approve numbers it (latest version bumped as proposed; 1.0.0 for a plugin's first), writes that number into its plugin.json and supersedes the other proposals from the same base; reject keeps the reason; wait leaves it for the owner on the web. kb_kit_not_pending when it was decided or checked already; kb_kit_changed when the plugin moved on since it was proposed. op_id is required."},
		true, func(ctx context.Context, v kb.Viewer, in kbKitReviewPutInput) (any, error) {
			opID, err := machineOpID(in.OpID)
			if err != nil {
				return nil, err
			}
			report, err := kitRaw(in.Report, "report")
			if err != nil {
				return nil, err
			}
			jev, err := kitRaw(in.Jev, "jev")
			if err != nil {
				return nil, err
			}
			ver, err := t.h.cfg.KB.ReviewAIKit(ctx, v, kb.AIKitReview{ID: in.ID, Machine: in.Machine, Report: report, Outcome: in.Outcome, Jev: jev, Reason: in.Reason}, opID)
			if err != nil {
				return nil, err
			}
			return map[string]any{"version": ver}, nil
		})
}

type kbKitPublishClaimInput struct {
	Machine string `json:"machine" jsonschema:"this machine, as the memory sync names it"`
}

func addKBKitPublishClaim(s *mcp.Server, t *toolset) {
	addMachineTool(s, t, &mcp.Tool{Name: "kb_kit_publish_claim", Title: "Claim the AI kit publish lease", Annotations: idempotent,
		Description: fmt.Sprintf("For the owner's tunelo machine only, never for an AI session: takes (or keeps) the lease to push approved plugin versions into the owner's marketplace repository; it lasts %s and only one machine holds it. With the lease: every plugin's latest version (deleted ones to remove), with the files of those approved but not published yet. Push them, then call kb_kit_publish_done. Without it (lease false), do nothing this round.", kb.AIKitPublishLeaseTTL)},
		true, func(ctx context.Context, v kb.Viewer, in kbKitPublishClaimInput) (any, error) {
			c, err := t.h.cfg.KB.ClaimAIKitPublish(ctx, v, in.Machine)
			if err != nil {
				return nil, err
			}
			plugins := make([]map[string]any, len(c.Plugins))
			for i, p := range c.Plugins {
				plugins[i] = map[string]any{"name": p.Name, "scope": p.Scope, "repo": p.Repo, "description": p.Description, "deleted": p.Deleted,
					"version": p.Version, "status": p.Status, "sha256": p.SHA256}
				if p.Files != nil {
					plugins[i]["files"] = kitFilesOut(p.Files)
				}
			}
			out := map[string]any{"lease": c.Lease, "plugins": plugins}
			if c.Lease {
				out["lease_until"] = c.LeaseUntil
			}
			return out, nil
		})
}

type kbKitPublishDoneInput struct {
	Machine  string        `json:"machine" jsonschema:"this machine, holding the lease"`
	Commit   string        `json:"commit" jsonschema:"the marketplace repository's commit id that holds them, lower-case hex"`
	Versions []kb.AIKitRef `json:"versions" jsonschema:"the versions pushed, each {name, version}"`
	kbWriteRef
}

func addKBKitPublishDone(s *mcp.Server, t *toolset) {
	addMachineTool(s, t, &mcp.Tool{Name: "kb_kit_publish_done", Title: "Mark AI kit versions published", Annotations: idempotent,
		Description: "For the owner's tunelo machine only, never for an AI session: marks the versions pushed into the marketplace published in commit, and gives the lease back. kb_kit_not_publisher when this machine no longer holds a live lease (claim it again and push again). op_id is required."},
		true, func(ctx context.Context, v kb.Viewer, in kbKitPublishDoneInput) (any, error) {
			opID, err := machineOpID(in.OpID)
			if err != nil {
				return nil, err
			}
			n, err := t.h.cfg.KB.AIKitPublished(ctx, v, kb.AIKitPublish{Machine: in.Machine, Commit: in.Commit, Versions: in.Versions}, opID)
			if err != nil {
				return nil, err
			}
			return map[string]any{"published": n}, nil
		})
}

type kbKitMachineReportInput struct {
	Machine string    `json:"machine" jsonschema:"this machine, as the memory sync names it"`
	Report  kitObject `json:"report" jsonschema:"what it runs: plugins and versions installed, marketplace, third-party plugins and skills (name, source, version); a JSON object of at most 64 KiB"`
}

func addKBKitMachineReport(s *mcp.Server, t *toolset) {
	addMachineTool(s, t, &mcp.Tool{Name: "kb_kit_machine_report", Title: "Say what AI kit this machine runs", Annotations: idempotent,
		Description: "For the owner's tunelo machine only, never for an AI session: replaces this machine's last report of the plugins it runs, shown to the owner on the web. Names, sources and versions only, never a secret (kb_secret_detected)."},
		true, func(ctx context.Context, v kb.Viewer, in kbKitMachineReportInput) (any, error) {
			report, err := kitRaw(in.Report, "report")
			if err != nil {
				return nil, err
			}
			if err := t.h.cfg.KB.ReportAIKitMachine(ctx, v, in.Machine, report); err != nil {
				return nil, err
			}
			return map[string]any{"ok": true}, nil
		})
}
