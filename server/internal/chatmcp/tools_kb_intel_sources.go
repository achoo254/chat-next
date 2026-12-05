package chatmcp

import (
	"context"

	"app.local/server/internal/kb"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// The tools of the intelligence sources (ADR 0041), for the owner's own
// tunelo machine only, never for an AI session: tunelo offers them in no
// tool group. The list of chats to read and how far each was read live in
// the knowledge base, one list for the account; only the machine the owner
// chose reads them. kb_intel_sources_read (kb:read) says whether the
// calling machine is the reader and, if so, what to read;
// kb_intel_sources_report (kb:write) records what the reader did in one
// look, and refuses any other machine with kb_intel_not_reader;
// kb_intel_sources_import (kb:write) takes a machine's former local list
// once. Answers hold chat ids, titles and positions, never a message.

type intelSourcesReadInput struct {
	MachineID int64 `json:"machine_id" jsonschema:"this machine's id in Chat (tunelo's machineId)"`
}

type intelSourceShown struct {
	ChatID int64  `json:"chat_id"`
	Title  string `json:"title"`
	App    string `json:"app"`
	// SeenSeq is null before the first read: start from the chat's newest
	// message.
	SeenSeq      *int64 `json:"seen_seq"`
	State        string `json:"state"`
	HiddenFromAI bool   `json:"hidden_from_ai"`
}

type intelSourceUpdateArg struct {
	ChatID  int64  `json:"chat_id" jsonschema:"the chat"`
	SeenSeq *int64 `json:"seen_seq,omitempty" jsonschema:"the newest message read; null keeps it (a position never goes back)"`
	State   string `json:"state" jsonschema:"ok, hidden, no_ai or error"`
	Error   string `json:"error,omitempty" jsonschema:"a short code of lower-case letters and _ with state error"`
}

type intelSourcesReportInput struct {
	MachineID int64                  `json:"machine_id" jsonschema:"this machine's id in Chat (tunelo's machineId)"`
	Sources   []intelSourceUpdateArg `json:"sources,omitempty" jsonschema:"what this look did of each source read, at most 50"`
	// A report is not kept to answer a retry (sending it twice writes the
	// same values twice); op_id is checked like every write's.
	kbWriteRef
}

type intelSourceImportArg struct {
	ChatID  int64  `json:"chat_id" jsonschema:"the chat"`
	Title   string `json:"title,omitempty" jsonschema:"its title, at most 120 characters"`
	App     string `json:"app,omitempty" jsonschema:"telegram, zalo, or empty for Chat itself"`
	SeenSeq *int64 `json:"seen_seq,omitempty" jsonschema:"the newest message read; omit when none was"`
}

type intelSourcesImportInput struct {
	MachineID int64                  `json:"machine_id" jsonschema:"this machine's id in Chat (tunelo's machineId)"`
	HasAI     bool                   `json:"has_ai,omitempty" jsonschema:"this machine holds an Advisor key"`
	Sources   []intelSourceImportArg `json:"sources" jsonschema:"the machine's former local list, at most 50"`
	kbWriteRef
}

func addKBIntelSourcesRead(s *mcp.Server, t *toolset) {
	addTool(s, t, &mcp.Tool{Name: "kb_intel_sources_read", Title: "The intelligence sources this machine reads", Annotations: readOnly,
		Description: "For tunelo's security news reader only, never for an AI session: whether this machine is the one the owner chose to read the intelligence sources and, if it is, every source with how far it was read."},
		kbRun(t, false, func(ctx context.Context, v kb.Viewer, in intelSourcesReadInput) (any, error) {
			r, err := t.h.cfg.KB.IntelSourcesForReader(ctx, v, in.MachineID)
			if err != nil {
				return nil, err
			}
			shown := make([]intelSourceShown, 0, len(r.Sources))
			for _, src := range r.Sources {
				shown = append(shown, intelSourceShown{ChatID: src.ChatID, Title: src.Title, App: src.App, SeenSeq: src.SeenSeq, State: src.State, HiddenFromAI: src.HiddenFromAI})
			}
			return map[string]any{"reader": r.Reader, "sources": shown}, nil
		}))
}

func addKBIntelSourcesReport(s *mcp.Server, t *toolset) {
	addTool(s, t, &mcp.Tool{Name: "kb_intel_sources_report", Title: "Report a look at the intelligence sources", Annotations: additive,
		Description: "For tunelo's security news reader only: record how far this machine read each source and its state in one look. Only the machine the owner chose may; any other gets kb_intel_not_reader and must stop reading."},
		kbRun(t, true, func(ctx context.Context, v kb.Viewer, in intelSourcesReportInput) (any, error) {
			if _, err := kbOpID(in.OpID); err != nil {
				return nil, err
			}
			updates := make([]kb.IntelSourceUpdate, len(in.Sources))
			for i, a := range in.Sources {
				updates[i] = kb.IntelSourceUpdate{ChatID: a.ChatID, SeenSeq: a.SeenSeq, State: a.State, Error: a.Error}
			}
			return t.h.cfg.KB.ReportIntelSources(ctx, v, in.MachineID, updates)
		}))
}

func addKBIntelSourcesImport(s *mcp.Server, t *toolset) {
	addTool(s, t, &mcp.Tool{Name: "kb_intel_sources_import", Title: "Hand over this machine's former intelligence sources", Annotations: additive,
		Description: "For tunelo's security news reader only: hand over the list of sources this machine kept on its own before the list moved to Chat. Taken only while the account has no source at all; chats hidden from AI or left are skipped. With has_ai and no reader chosen yet, this machine becomes the reader."},
		kbRun(t, true, func(ctx context.Context, v kb.Viewer, in intelSourcesImportInput) (any, error) {
			opID, err := kbOpID(in.OpID)
			if err != nil {
				return nil, err
			}
			sources := make([]kb.IntelImportSource, len(in.Sources))
			for i, a := range in.Sources {
				sources[i] = kb.IntelImportSource{ChatID: a.ChatID, Title: a.Title, App: a.App, SeenSeq: a.SeenSeq}
			}
			return t.h.cfg.KB.ImportIntelSources(ctx, v, kb.IntelImport{MachineID: in.MachineID, HasAI: in.HasAI, Sources: sources}, opID)
		}))
}
