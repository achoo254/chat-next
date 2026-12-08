package chatmcp

import (
	"context"
	"errors"
	"time"

	"app.local/server/internal/kb"
	"connectrpc.com/connect"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// The tools of the owner's tunelo machine, which manages the knowledge base
// on the owner's behalf (ADR 0043; owner decision 07/12/2026): capture a
// new document, update, trash or classify one, list them for the weekly
// clean-up and pick the crystal of a root topic. Only a token of the
// tunelo-agent client is offered them; any other caller that names one is
// refused (kb_capture_not_machine) before anything is read or written. They
// are internal tools of the machine, never in an AI session's tool group.

// tuneloAgentClientID is the OAuth client of the owner's tunelo machines:
// only a token it holds may use the machine tools (ADR 0043).
const tuneloAgentClientID = "tunelo-agent"

// kbCaptureGuide is how a captured document is written, so every capture
// reads the same and a later export finds the same parts in each.
const kbCaptureGuide = `Write it as: a title that is a clear question or subject; a first block "> [!TLDR]" of one to three lines; "## Khi nào dùng" (when this applies); the steps or the explanation; "## Nguồn" naming the kind of source (never quoting people, never a name, phone, email, password, IP or machine detail).`

// kbTopicGuide is how documents are filed under topics.
const kbTopicGuide = `Tag it with topic paths such as "Hạ tầng/Ceph" (root branch, then narrower ones, separated by /), reusing the branches the owner already has.`

var errNotMachine = connect.NewError(connect.CodePermissionDenied,
	errors.New("kb_capture_not_machine: only the owner's tunelo machine uses this tool"))

// kbClassProbabilitiesArg are the Advisor's probabilities.
type kbClassProbabilitiesArg struct {
	Public       float64 `json:"public" jsonschema:"0 to 1"`
	Normal       float64 `json:"normal" jsonschema:"0 to 1"`
	Confidential float64 `json:"confidential" jsonschema:"0 to 1"`
}

// kbClassMetaArg is how the Advisor weighed a document.
type kbClassMetaArg struct {
	Probabilities kbClassProbabilitiesArg `json:"probabilities" jsonschema:"the probability of each classification"`
	Verdict       string                  `json:"verdict" jsonschema:"confident, unsure (the stricter of the two likeliest was chosen) or fallback (the Advisor did not answer: confidential until weighed again)"`
}

// kbClassArgs are the classification inputs a machine tool takes.
type kbClassArgs struct {
	Classification     string          `json:"classification,omitempty" jsonschema:"public, normal or confidential, as the Advisor chose it"`
	ClassificationMeta *kbClassMetaArg `json:"classification_meta,omitempty" jsonschema:"how the Advisor weighed it; only with classification"`
}

// advisorClass is the classification given, or nil when none is.
func (a kbClassArgs) advisorClass() (*kb.AdvisorClass, error) {
	if a.Classification == "" {
		if a.ClassificationMeta != nil {
			return nil, invalidArg("invalid_arguments: classification_meta needs classification")
		}
		return nil, nil
	}
	c := &kb.AdvisorClass{Classification: a.Classification}
	if m := a.ClassificationMeta; m != nil {
		c.Meta = &kb.ClassificationMeta{Verdict: m.Verdict, Probabilities: kb.ClassProbabilities{
			Public: m.Probabilities.Public, Normal: m.Probabilities.Normal, Confidential: m.Probabilities.Confidential,
		}}
	}
	return c, nil
}

// machineOpID is the operation id a machine tool must send: a machine
// retries on its own, and without a fixed one a lost answer would write
// twice.
func machineOpID(given string) (string, error) {
	if given == "" {
		return "", invalidArg("invalid_arguments: op_id is required; derive it from the change so a retry sends the same one")
	}
	return kbOpID(given)
}

// addMachineTool adds a tool only a tunelo-agent token is offered, and
// refuses any other caller that names it.
func addMachineTool[In any](s *mcp.Server, t *toolset, tool *mcp.Tool, write bool, run func(ctx context.Context, v kb.Viewer, in In) (any, error)) {
	if t.c.token.ClientID != tuneloAgentClientID {
		return
	}
	addTool(s, t, tool, kbRun(t, write, func(ctx context.Context, v kb.Viewer, in In) (any, error) {
		if t.c.token.ClientID != tuneloAgentClientID {
			return nil, errNotMachine
		}
		return run(ctx, v, in)
	}))
}

type kbCaptureNoteInput struct {
	Title      string   `json:"title" jsonschema:"1 to 200 characters: a clear question or subject"`
	Markdown   string   `json:"markdown" jsonschema:"the document in Markdown, in the standard shape"`
	Lang       string   `json:"lang,omitempty" jsonschema:"vi (default) or en"`
	Origin     string   `json:"origin" jsonschema:"ai_chat, ai_session, work_group, intel_digest or arch_digest"`
	OriginRef  string   `json:"origin_ref,omitempty" jsonschema:"an id of the source (session id, chat id and message range, news ids): letters, digits and : . _ / - only, never words of the source"`
	AIModel    string   `json:"ai_model,omitempty" jsonschema:"the model that wrote it"`
	Confidence float64  `json:"confidence" jsonschema:"how sure the writer is that it is right and worth keeping, 0 to 1"`
	Tags       []string `json:"tags,omitempty" jsonschema:"topic paths such as Hạ tầng/Ceph, at most 32"`
	kbClassArgs
	kbWriteRef
}

func addKBCaptureNote(s *mcp.Server, t *toolset) {
	addMachineTool(s, t, &mcp.Tool{Name: "kb_capture_note", Title: "Capture a document on the owner's behalf", Annotations: additive,
		Description: "For the owner's tunelo machine only, never for an AI session: saves at once, without asking, a private document the machine's AI distilled from one of its sources into the owner's «AI ghi» collection, with where it came from, its topic tags and the classification the Advisor chose. Search the owner's documents first and prefer kb_capture_update of one on the same subject. At most 50 a day (kb_capture_cap); refused while the owner hides «AI ghi» from AI (kb_capture_off) or when it holds a secret. " + kbCaptureGuide + " " + kbTopicGuide},
		true, func(ctx context.Context, v kb.Viewer, in kbCaptureNoteInput) (any, error) {
			lang, err := kbLang(in.Lang)
			if err != nil {
				return nil, err
			}
			opID, err := machineOpID(in.OpID)
			if err != nil {
				return nil, err
			}
			class, err := in.advisorClass()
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
				Tags: in.Tags, Class: class,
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
		})
}

type kbCaptureUpdateInput struct {
	ID         string   `json:"id" jsonschema:"the document id, or its link"`
	Title      *string  `json:"title,omitempty" jsonschema:"a new title, 1 to 200 characters; omit to keep it"`
	Markdown   *string  `json:"markdown,omitempty" jsonschema:"the whole new body in Markdown (the old one stays in the history); omit to keep it"`
	Tags       []string `json:"tags,omitempty" jsonschema:"the whole new set of topic tags; omit to keep them, [] removes them"`
	AIModel    string   `json:"ai_model,omitempty" jsonschema:"the model that wrote the change"`
	Confidence *float64 `json:"confidence,omitempty" jsonschema:"how sure the writer is, 0 to 1"`
	kbWriteRef
}

func addKBCaptureUpdate(s *mcp.Server, t *toolset) {
	addMachineTool(s, t, &mcp.Tool{Name: "kb_capture_update", Title: "Update a document on the owner's behalf", Annotations: destructive,
		Description: "For the owner's tunelo machine only, never for an AI session: writes at once a new AI-made version of one of the owner's notes or processes (a new body, title, or both), also of one a person wrote last, and/or replaces its tags. op_id is required. Refused for a shared document (kb_shared), a memory topic, a stored file, one hidden from AI (kb_not_found) and text adding a secret. Updates, trashings and classifications share a cap of 200 a day (kb_capture_cap). " + kbCaptureGuide + " " + kbTopicGuide},
		true, func(ctx context.Context, v kb.Viewer, in kbCaptureUpdateInput) (any, error) {
			id, err := kbID(in.ID, "id")
			if err != nil {
				return nil, err
			}
			opID, err := machineOpID(in.OpID)
			if err != nil {
				return nil, err
			}
			d, err := t.h.cfg.KB.CaptureUpdate(ctx, v, id, kb.CaptureChange{
				Title: in.Title, Markdown: in.Markdown, Tags: in.Tags, AIModel: in.AIModel, Confidence: in.Confidence,
			}, opID)
			if err != nil {
				return nil, err
			}
			docs, err := t.views(ctx, v, []kb.Document{d})
			if err != nil {
				return nil, err
			}
			return map[string]any{"saved": true, "version": d.Version, "document": docs[0]}, nil
		})
}

type kbCaptureTrashInput struct {
	ID     string `json:"id" jsonschema:"the document id, or its link"`
	Reason string `json:"reason" jsonschema:"why, one line of at most 200 characters (e.g. merged into the kept document, empty)"`
	KeptID string `json:"kept_id,omitempty" jsonschema:"the document kept instead (a duplicate merged into it), id or link"`
	kbWriteRef
}

func addKBCaptureTrash(s *mcp.Server, t *toolset) {
	addMachineTool(s, t, &mcp.Tool{Name: "kb_capture_trash", Title: "Trash a document on the owner's behalf", Annotations: destructive,
		Description: "For the owner's tunelo machine only, never for an AI session: moves one of the owner's documents (a duplicate, or an empty one) to the trash, where it stays 30 days and can be restored, with the reason and the document kept instead. op_id is required. Refused for a shared document (kb_shared), a memory topic and one hidden from AI (kb_not_found). Counts toward the cap of 200 changes a day (kb_capture_cap)."},
		true, func(ctx context.Context, v kb.Viewer, in kbCaptureTrashInput) (any, error) {
			id, err := kbID(in.ID, "id")
			if err != nil {
				return nil, err
			}
			kept := ""
			if in.KeptID != "" {
				if kept, err = kbID(in.KeptID, "kept_id"); err != nil {
					return nil, err
				}
			}
			opID, err := machineOpID(in.OpID)
			if err != nil {
				return nil, err
			}
			d, err := t.h.cfg.KB.CaptureTrash(ctx, v, id, in.Reason, kept, opID)
			if err != nil {
				return nil, err
			}
			return map[string]any{"trashed": true, "document_id": d.ID, "title": d.Title, "restore_within_days": kb.TrashDays}, nil
		})
}

type kbCaptureClassifyInput struct {
	ID                 string          `json:"id" jsonschema:"the document id, or its link"`
	Classification     string          `json:"classification" jsonschema:"public, normal or confidential, as the Advisor chose it"`
	ClassificationMeta *kbClassMetaArg `json:"classification_meta,omitempty" jsonschema:"how the Advisor weighed it"`
	kbWriteRef
}

func addKBCaptureClassify(s *mcp.Server, t *toolset) {
	addMachineTool(s, t, &mcp.Tool{Name: "kb_capture_classify", Title: "Keep the Advisor's classification of a document", Annotations: idempotent,
		Description: "For the owner's tunelo machine only, never for an AI session: keeps the classification the Advisor chose for one of the owner's documents (public, normal or confidential). A document the owner classified by hand keeps theirs (applied false, reason owner_set). Confidential takes the document's publication and share links away. op_id is required. Counts toward the cap of 200 changes a day (kb_capture_cap)."},
		true, func(ctx context.Context, v kb.Viewer, in kbCaptureClassifyInput) (any, error) {
			id, err := kbID(in.ID, "id")
			if err != nil {
				return nil, err
			}
			if in.Classification == "" {
				return nil, invalidArg("invalid_arguments: classification is required")
			}
			class, err := kbClassArgs{Classification: in.Classification, ClassificationMeta: in.ClassificationMeta}.advisorClass()
			if err != nil {
				return nil, err
			}
			opID, err := machineOpID(in.OpID)
			if err != nil {
				return nil, err
			}
			res, err := t.h.cfg.KB.CaptureClassify(ctx, v, id, *class, opID)
			if err != nil {
				return nil, err
			}
			out := map[string]any{"applied": res.Applied, "document_id": res.Document.ID,
				"classification": res.Document.Classification, "classification_by": res.Document.ClassificationBy}
			if res.Reason != "" {
				out["reason"] = res.Reason
			}
			return out, nil
		})
}

type kbCaptureListInput struct {
	Offset           int  `json:"offset,omitempty" jsonschema:"next_offset of the previous page"`
	Limit            int  `json:"limit,omitempty" jsonschema:"1 to 100; 0 means 50"`
	UnclassifiedOnly bool `json:"unclassified_only,omitempty" jsonschema:"only the documents still to weigh: never classified, or by the Advisor's fallback verdict"`
}

type kbCaptureListItem struct {
	ID               string   `json:"id"`
	Title            string   `json:"title"`
	Tags             []string `json:"tags"`
	Classification   string   `json:"classification"`
	ClassificationBy string   `json:"classification_by,omitempty"`
	// ClassificationMeta is the Advisor's last weighing (probabilities, verdict, at); absent when none.
	ClassificationMeta *kb.ClassificationMeta `json:"classification_meta,omitempty"`
	Origin             string                 `json:"origin"`
	UpdatedAt          string                 `json:"updated_at"`
	Excerpt            string                 `json:"excerpt"`
	// Shared: others can read it (public or a live link), so it cannot be changed (kb_shared).
	Shared bool `json:"shared"`
}

func addKBCaptureList(s *mcp.Server, t *toolset) {
	addMachineTool(s, t, &mcp.Tool{Name: "kb_capture_list", Title: "List the owner's documents for the clean-up", Annotations: readOnly,
		Description: "For the owner's tunelo machine only, never for an AI session: one page of the owner's documents outside the trash and the memory, the latest changed first: id, title, tags, classification, classification_by, classification_meta (the Advisor's last weighing, with verdict), origin, updated_at, shared (others can read it, so it cannot be changed) and an excerpt of at most 300 characters; next_offset is null on the last page. unclassified_only lists those still to weigh: never classified, or by the Advisor's fallback verdict (never one the owner classified). Documents hidden from AI are left out."},
		false, func(ctx context.Context, v kb.Viewer, in kbCaptureListInput) (any, error) {
			limit := in.Limit
			if limit == 0 {
				limit = 50
			}
			page, err := t.h.cfg.KB.CaptureList(ctx, v, kb.AIPathMCP, in.Offset, limit, in.UnclassifiedOnly)
			if err != nil {
				return nil, err
			}
			docs := make([]kbCaptureListItem, len(page.Documents))
			for i, d := range page.Documents {
				docs[i] = kbCaptureListItem{ID: d.ID, Title: d.Title, Tags: d.Tags, Classification: d.Classification,
					ClassificationBy: d.ClassificationBy, ClassificationMeta: d.ClassificationMeta, Origin: d.Origin, UpdatedAt: d.UpdatedAt.UTC().Format(time.RFC3339), Excerpt: d.Excerpt, Shared: d.Shared}
			}
			// next_offset is null on the last page.
			var next *int
			if page.NextOffset > 0 {
				next = &page.NextOffset
			}
			return map[string]any{"documents": docs, "next_offset": next}, nil
		})
}

type kbCaptureTopicArtInput struct {
	Branch  string `json:"branch" jsonschema:"a root topic (the part of a tag before the first /), at most 64 characters"`
	Crystal string `json:"crystal" jsonschema:"networking, kubernetes, linux, observability, docker, weekly, personal, cloud, ai, database, devops, email, legal, marketing, security, webdev, git (source repositories) or api; personal when none fits"`
}

func addKBCaptureTopicArt(s *mcp.Server, t *toolset) {
	addMachineTool(s, t, &mcp.Tool{Name: "kb_capture_topic_art", Title: "Pick the crystal of a root topic", Annotations: idempotent,
		Description: "For the owner's tunelo machine only, never for an AI session: sets the crystal the owner's topic index shows for a root topic branch (the same branch again replaces it) and returns every crystal set (topic_art)."},
		true, func(ctx context.Context, v kb.Viewer, in kbCaptureTopicArtInput) (any, error) {
			list, err := t.h.cfg.KB.SetTopicArt(ctx, v, in.Branch, in.Crystal)
			if err != nil {
				return nil, err
			}
			return map[string]any{"saved": true, "topic_art": list}, nil
		})
}
