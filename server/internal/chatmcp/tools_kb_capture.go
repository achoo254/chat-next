package chatmcp

import (
	"context"
	"errors"

	"app.local/server/internal/kb"
	"connectrpc.com/connect"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// tuneloAgentClientID is the OAuth client of the owner's tunelo machines:
// only a token it holds may capture (ADR 0043).
const tuneloAgentClientID = "tunelo-agent"

// kbCaptureGuide is how a captured document is written, so every capture
// reads the same and a later export finds the same parts in each.
const kbCaptureGuide = `Write it as: a title that is a clear question or subject; a first block "> [!TLDR]" of one to three lines; "## Khi nào dùng" (when this applies); the steps or the explanation; "## Nguồn" naming the kind of source (never quoting people, never a name, phone, email, password, IP or machine detail).`

type kbCaptureNoteInput struct {
	Title      string  `json:"title" jsonschema:"1 to 200 characters: a clear question or subject"`
	Markdown   string  `json:"markdown" jsonschema:"the document in Markdown, in the standard shape"`
	Lang       string  `json:"lang,omitempty" jsonschema:"vi (default) or en"`
	Origin     string  `json:"origin" jsonschema:"ai_chat, ai_session, work_group, intel_digest or arch_digest"`
	OriginRef  string  `json:"origin_ref,omitempty" jsonschema:"an id of the source (session id, chat id and message range, news ids): letters, digits and : . _ / - only, never words of the source"`
	AIModel    string  `json:"ai_model,omitempty" jsonschema:"the model that wrote it"`
	Confidence float64 `json:"confidence" jsonschema:"how sure the writer is that it is right and worth keeping, 0 to 1"`
	kbWriteRef
}

func addKBCaptureNote(s *mcp.Server, t *toolset) {
	// Only the machine's own token is offered the tool; any other client never sees it.
	if t.c.token.ClientID != tuneloAgentClientID {
		return
	}
	addTool(s, t, &mcp.Tool{Name: "kb_capture_note", Title: "Capture a document on the owner's behalf", Annotations: additive,
		Description: "For the owner's tunelo machine only, never for an AI session: saves at once, without asking, a private document the machine's AI distilled from one of its sources into the owner's «AI ghi» collection, with where it came from. At most 50 a day (kb_capture_cap); refused while the owner hides «AI ghi» from AI (kb_capture_off) or when it holds a secret. " + kbCaptureGuide},
		kbRun(t, true, func(ctx context.Context, v kb.Viewer, in kbCaptureNoteInput) (any, error) {
			if t.c.token.ClientID != tuneloAgentClientID {
				return nil, connect.NewError(connect.CodePermissionDenied, errors.New("kb_capture_not_machine: only the owner's tunelo machine captures documents"))
			}
			lang, err := kbLang(in.Lang)
			if err != nil {
				return nil, err
			}
			// A machine retries on its own: without a fixed op_id a lost answer would write the document twice.
			if in.OpID == "" {
				return nil, invalidArg("invalid_arguments: op_id is required; derive it from origin, origin_ref and the text so a retry sends the same one")
			}
			opID, err := kbOpID(in.OpID)
			if err != nil {
				return nil, err
			}
			// Read the collections first: while AI is off this fails before anything is written.
			colls, err := t.kbCollections(ctx, v)
			if err != nil {
				return nil, err
			}
			d, err := t.h.cfg.KB.Capture(ctx, v, kb.Capture{
				Title: in.Title, Markdown: in.Markdown, Lang: lang,
				Origin: in.Origin, OriginRef: in.OriginRef, AIModel: in.AIModel, Confidence: in.Confidence,
			}, opID)
			if err != nil {
				return nil, err
			}
			if _, ok := colls[d.CollectionID]; !ok {
				// «AI ghi» was made by this very capture: read the collections again to name it.
				if colls, err = t.kbCollections(ctx, v); err != nil {
					return nil, err
				}
			}
			return map[string]any{"saved": true, "document": t.view(d, colls)}, nil
		}))
}
