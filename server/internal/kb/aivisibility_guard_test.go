package kb

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// aiPackages are the server packages that send content out for AI or Jev:
// the MCP endpoint, the machine API (tunelo), the advisor and assistants,
// the reply assistant and the hooks that ask Jev. A new one goes here.
var aiPackages = []string{"chatmcp", "machineapi", "replyassist", "assistant", "hooks", "chat", "kbmeaning"}

// aiReads are the only calls of the knowledge base those packages may
// make: each reads for AI right before the send and leaves out what is
// hidden from AI, or (the AI writes of ai_tools.go and Remember) touches
// only what AI may read and answers nothing else. Status tells only the
// state of the switch. The memory check (ReviewMemoryForAI,
// ApplyMemoryReview) reads and changes only topics AI may read.
// ReportMemorySync records counts of a machine's memory sync and reads
// nothing back but its lease. AddIntel, ListIntel and GetIntel keep and
// read the owner's security news, which is not a document and has no
// hidden from AI rule: the owner's machine hands it over to be read by AI.
// IntelSourcesForReader, ReportIntelSources and ImportIntelSources keep the
// list of chats the owner's machine reads and how far: ids, titles and
// positions, never a document; a chat hidden from AI is refused or marked.
// ArchSourcesForReader, ReportArchSources, AddArchCandidates,
// DecideArchSource and AddArchItems do the same for the Architecture menu:
// its sources, decisions and news are the owner's own, never a document,
// and a source whose chat is hidden from AI is marked. CheckArchReader only
// says whether a machine is the chosen reader; it reads no content.
// ArchItemsToTranslate and TranslateArchItems hand the owner's own
// architecture news to their machine's AI for its Vietnamese and keep it.
// ArchItemsRecent hands the week's architecture news to the reader machine's
// AI (the owner's own news, never a document), and SaveArchNotes keeps what
// it wrote as AI-made notes: it creates only notes AI may read and rewrites
// only ones AI may edit (not hidden from AI, not shared, not in the trash),
// skipping any other. ArchNotesCurrent reads back only
// those notes AI may read, for the machine's AI to update them. Capture keeps what the owner's machine's AI
// distilled as a new private AI-made document in «AI ghi», refused while that collection is hidden from AI (ADR 0043);
// it reads nothing back. CaptureUpdate, CaptureTrash and CaptureClassify
// change only documents AI may read (and, but for a classification, not
// shared), CaptureList lists only those, and SetTopicArt keeps the crystal of
// a topic branch, never content. ListAIRules and PutAIRule read and keep the
// owner's own AI rule files for the owner's machines (ADR 0047), never a
// document. ListAIKit, AIKitHistory, GetAIKitVersion, ProposeAIKit,
// RollbackAIKit, AIKitReviewQueue, ReviewAIKit, ClaimAIKitPublish,
// AIKitPublished and ReportAIKitMachine read and keep the owner's own
// Claude Code plugins and what each machine runs (ADR 0050), never a
// document.
// ArchNotes (the web's list of them) is not here: it
// reads documents without the hidden-from-AI rule and no AI path calls it.
var aiReads = []string{"ForAI", "SendToAI", "SearchForAI", "RecordChatAIChoice", "KeepChatAIChoices",
	"ListForAI", "CollectionsForAI", "MemoryForAI", "CreateForAI", "EditForAI", "SetTagsForAI", "FormerCollectionTag",
	"TrashForAI", "RestoreForAI", "SaveMessageForAI", "Remember", "Status", "CreatedForAI", "EditedForAI",
	"ReviewMemoryForAI", "ApplyMemoryReview", "CandidatesForAI", "PassagesForAI", "MeaningHitsForAI", "ReportMemorySync",
	"AddIntel", "ListIntel", "GetIntel", "IntelSourcesForReader", "ReportIntelSources", "ImportIntelSources",
	"ArchSourcesForReader", "ReportArchSources", "AddArchCandidates", "DecideArchSource", "AddArchItems", "CheckArchReader",
	"ArchItemsToTranslate", "TranslateArchItems", "ArchItemsRecent", "SaveArchNotes", "ArchNotesCurrent", "Capture",
	"CaptureUpdate", "CaptureTrash", "CaptureClassify", "CaptureList", "SetTopicArt", "ListAIRules", "PutAIRule",
	"ListAIKit", "AIKitHistory", "GetAIKitVersion", "ProposeAIKit", "RollbackAIKit", "AIKitReviewQueue", "ReviewAIKit",
	"ClaimAIKitPublish", "AIKitPublished", "ReportAIKitMachine"}

// No package on a path to AI reads the knowledge base around the hidden
// from AI rule: it either does not use package kb, or calls only aiReads.
// Its own SQL never reaches the kb tables either (TestNoQueryOutsidePackage).
func TestAIPathsReadOnlyThroughTheAIGate(t *testing.T) {
	typ := reflect.TypeFor[*Service]()
	var forbidden []string
	for i := range typ.NumMethod() {
		if name := typ.Method(i).Name; !slices.Contains(aiReads, name) {
			forbidden = append(forbidden, name)
		}
	}
	for _, pkg := range aiPackages {
		dir := filepath.Join(serverRoot, "internal", pkg)
		files, err := filepath.Glob(filepath.Join(dir, "*.go"))
		if err != nil || len(files) == 0 {
			t.Fatalf("%s: no Go files (%v)", dir, err)
		}
		for _, path := range files {
			if strings.HasSuffix(path, "_test.go") {
				continue
			}
			for _, bad := range kbCallsOutsideGate(t, path, forbidden) {
				t.Errorf("%s calls kb %s: content for AI goes through %v only", path, bad, aiReads)
			}
		}
	}
}

// kbCallsOutsideGate returns the forbidden knowledge base methods a file
// that imports package kb names. Without type information any selector of
// that name counts: a false alarm is renamed, a miss is a leak.
func kbCallsOutsideGate(t *testing.T, path string, forbidden []string) []string {
	t.Helper()
	src, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	file, err := parser.ParseFile(token.NewFileSet(), path, src, parser.SkipObjectResolution)
	if err != nil {
		t.Fatalf("%s: %v", path, err)
	}
	imports := false
	for _, imp := range file.Imports {
		if p, _ := strconv.Unquote(imp.Path.Value); p == "app.local/server/internal/kb" {
			imports = true
		}
	}
	if !imports {
		return nil
	}
	var out []string
	ast.Inspect(file, func(n ast.Node) bool {
		if sel, ok := n.(*ast.SelectorExpr); ok && slices.Contains(forbidden, sel.Sel.Name) {
			out = append(out, sel.Sel.Name)
		}
		return true
	})
	return out
}

// The guard itself catches a package that reads around the gate.
func TestAIGateGuardCatchesABypass(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "leak.go")
	src := "package leak\n\nimport \"app.local/server/internal/kb\"\n\nfunc f(s *kb.Service) { _, _ = s.GetDocument(nil, kb.Viewer{}, \"\") }\n"
	if err := os.WriteFile(path, []byte(src), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := kbCallsOutsideGate(t, path, []string{"GetDocument"}); !slices.Equal(got, []string{"GetDocument"}) {
		t.Fatalf("found %v", got)
	}
}
