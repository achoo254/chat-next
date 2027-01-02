package chatmcp

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"testing"

	"app.local/server/internal/kb"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// textSink keeps the text entries of an account export.
type textSink map[string]*bytes.Buffer

func (s textSink) Text(name string) (io.Writer, error) {
	s[name] = &bytes.Buffer{}
	return s[name], nil
}

func (textSink) File(string, int64) (io.Writer, bool, error) { return nil, false, nil }

func TestKBReadsAreCountedByCaller(t *testing.T) {
	e := newKBEnv(t, toChat...)
	ctx := context.Background()
	doc, err := e.kb.CreateDocument(ctx, kb.Viewer{UserID: e.owner}, kb.NewDocument{Title: "Zebra", Markdown: "zebra stripes", Kind: "note", Lang: "vi"}, "")
	if err != nil {
		t.Fatal(err)
	}
	cs := e.client(e.owner, ScopeKBRead)
	call := func(caller, name string, args map[string]any) {
		t.Helper()
		p := &mcp.CallToolParams{Name: name, Arguments: args}
		if caller != "" {
			p.Meta = mcp.Meta{aiCallerMeta: caller}
		}
		if res, err := cs.CallTool(ctx, p); err != nil || res.IsError {
			t.Fatalf("%s: %v %+v", name, err, res)
		}
	}
	call("terminal", "kb_search", map[string]any{"query": "zebra"})
	call("terminal", "kb_get_document", map[string]any{"id": doc.ID})
	call("machine", "kb_search", map[string]any{"query": "nothinglikethis"})
	call("", "kb_search", map[string]any{"query": "zebra"})
	// A refused read is not a read.
	wantToolError(t, cs, "kb_get_document", map[string]any{"id": "00000000-0000-4000-8000-000000000001"}, "kb_not_found")

	sink := textSink{}
	if err := e.kb.ExportAccount(ctx, e.owner, sink); err != nil {
		t.Fatal(err)
	}
	var searches []struct {
		Caller          string
		Searches, Empty int
	}
	var reads []struct {
		Caller        string
		Found, Opened int
	}
	if err := json.Unmarshal(sink["kb/ai_searches.json"].Bytes(), &searches); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(sink["kb/ai_reads.json"].Bytes(), &reads); err != nil {
		t.Fatal(err)
	}
	gotSearches, gotReads := map[string][2]int{}, map[string][2]int{}
	for _, s := range searches {
		gotSearches[s.Caller] = [2]int{s.Searches, s.Empty}
	}
	for _, r := range reads {
		gotReads[r.Caller] = [2]int{r.Found, r.Opened}
	}
	if len(gotSearches) != 3 || gotSearches["terminal"] != [2]int{1, 0} || gotSearches["machine"] != [2]int{1, 1} || gotSearches["other"] != [2]int{1, 0} {
		t.Fatalf("searches %v", gotSearches)
	}
	if len(gotReads) != 2 || gotReads["terminal"] != [2]int{1, 1} || gotReads["other"] != [2]int{1, 0} {
		t.Fatalf("reads %v", gotReads)
	}
}

// While the knowledge base only reads, a search still answers.
func TestKBSearchAnswersWhileNothingCanBeCounted(t *testing.T) {
	e := newKBEnv(t, kb.StateLegacy, kb.StateFrozen, kb.StateChatRead)
	mustCall(t, e.client(e.owner, ScopeKBRead), "kb_search", map[string]any{"query": "zebra"})
}
