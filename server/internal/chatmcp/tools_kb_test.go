package chatmcp

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"app.local/server/internal/auth"
	"app.local/server/internal/kb"
	"app.local/server/internal/store"
	"app.local/server/internal/store/testdb"
	"github.com/jackc/pgx/v5"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestMain(m *testing.M) { os.Exit(testdb.Main(m)) }

const (
	kbTenant    = "primary"
	kbWebOrigin = "https://chat.example.test"
)

var (
	kbReadTools = []string{"kb_arch_items_recent", "kb_arch_items_to_translate", "kb_arch_notes_current", "kb_arch_reading", "kb_arch_telegram_sample", "kb_arch_telegram_search", "kb_arch_telegram_similar", "kb_get_document", "kb_intel_get", "kb_intel_list", "kb_intel_sources_read", "kb_intel_triage_guide", "kb_list_documents",
		"kb_memory_index", "kb_memory_review", "kb_open_original", "kb_recent", "kb_search"}
	kbWriteTools = []string{"kb_arch_candidates_add", "kb_arch_decide", "kb_arch_items_add", "kb_arch_items_translate", "kb_arch_notes_save", "kb_arch_report", "kb_intel_add_items", "kb_intel_sources_import", "kb_intel_sources_report", "kb_memory_apply", "kb_memory_sync_report", "kb_remember", "kb_restore",
		"kb_save_message", "kb_save_note", "kb_set_tags", "kb_trash", "kb_update_note"}
)

// kbEnv is a migrated database with the knowledge base in a given state,
// two accounts and an MCP handler with the kb tools.
type kbEnv struct {
	t     *testing.T
	st    *store.Store
	kb    *kb.Service
	h     *Handler
	owner int64
	other int64
}

func newKBEnv(t *testing.T, states ...kb.State) *kbEnv {
	t.Helper()
	ctx := context.Background()
	url := testdb.New(t)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	if err := kb.Migrate(ctx, url, logger); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	if err := st.EnsureTenant(ctx, kbTenant, "hoandat.com", "hoandat.com"); err != nil {
		t.Fatal(err)
	}
	user := func(sub string) int64 {
		u, err := st.UpsertIdPUser(ctx, kbTenant, store.IdPProfile{Sub: sub, PreferredUsername: sub, Name: sub})
		if err != nil {
			t.Fatal(err)
		}
		return u.ID
	}
	e := &kbEnv{t: t, st: st, owner: user("acc_owner"), other: user("acc_other")}
	path := filepath.Join(t.TempDir(), "switch.json")
	connect := func(ctx context.Context) (*pgx.Conn, error) { return pgx.Connect(ctx, url) }
	for _, s := range states {
		if err := kb.Change(ctx, connect, path, func(sw kb.Switch) (kb.Switch, error) { sw.State = s; return sw, nil }); err != nil {
			t.Fatal(err)
		}
	}
	if e.kb, err = kb.New(st.Pool(), kbTenant, path); err != nil {
		t.Fatal(err)
	}
	confirm, err := newConfirmTokens([]byte("test session key of 32 bytes ok!"))
	if err != nil {
		t.Fatal(err)
	}
	e.h = &Handler{
		cfg:         Config{Resource: kbWebOrigin + "/mcp", TenantID: kbTenant, Store: st, KB: e.kb, Logger: logger},
		metadataURL: kbWebOrigin + metadataResourcePath, confirm: confirm, toolScopes: map[string]string{},
		schemas: mcp.NewSchemaCache(), webOrigin: kbWebOrigin,
	}
	for _, def := range e.h.tools() {
		e.h.toolScopes[def.name] = def.scope
	}
	return e
}

var toChat = []kb.State{kb.StateLegacy, kb.StateFrozen, kb.StateChatRead, kb.StateChat}

func (e *kbEnv) exec(sql string, args ...any) {
	e.t.Helper()
	if _, err := e.st.Pool().Exec(context.Background(), sql, args...); err != nil {
		e.t.Fatal(err)
	}
}

// client connects an MCP client acting for user with scopes.
func (e *kbEnv) client(user int64, scopes ...string) *mcp.ClientSession {
	e.t.Helper()
	return connectClient(e.t, e.h, caller{
		token: auth.AccessToken{Subject: "acc_" + strings.Repeat("x", int(user)), Scopes: scopes},
		user:  store.User{ID: user}, hasAccount: true,
	})
}

func connectClient(t *testing.T, h *Handler, c caller) *mcp.ClientSession {
	t.Helper()
	ctx := context.Background()
	ct, st := mcp.NewInMemoryTransports()
	ss, err := h.newServer(c).Connect(ctx, st, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ss.Close() })
	cs, err := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, ct, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cs.Close() })
	return cs
}

func toolNames(t *testing.T, cs *mcp.ClientSession) []string {
	t.Helper()
	list, err := cs.ListTools(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, tool := range list.Tools {
		if strings.HasPrefix(tool.Name, "kb_") {
			out = append(out, tool.Name)
		}
	}
	slices.Sort(out)
	return out
}

// call runs a tool and returns its JSON answer (or error text) and whether
// it failed.
func callTool(t *testing.T, cs *mcp.ClientSession, name string, args map[string]any) (map[string]any, string, bool) {
	t.Helper()
	res, err := cs.CallTool(context.Background(), &mcp.CallToolParams{Name: name, Arguments: args})
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	var text string
	for _, c := range res.Content {
		if tc, ok := c.(*mcp.TextContent); ok {
			text += tc.Text
		}
	}
	if res.IsError {
		return nil, text, true
	}
	out := map[string]any{}
	if err := json.Unmarshal([]byte(text), &out); err != nil {
		t.Fatalf("%s: %v in %s", name, err, text)
	}
	return out, text, false
}

func mustCall(t *testing.T, cs *mcp.ClientSession, name string, args map[string]any) (map[string]any, string) {
	t.Helper()
	out, text, failed := callTool(t, cs, name, args)
	if failed {
		t.Fatalf("%s failed: %s", name, text)
	}
	return out, text
}

func wantToolError(t *testing.T, cs *mcp.ClientSession, name string, args map[string]any, code string) {
	t.Helper()
	_, text, failed := callTool(t, cs, name, args)
	if !failed || !strings.Contains(text, code) {
		t.Fatalf("%s: %s, want an error %s", name, text, code)
	}
}

// linkPattern finds every URL in an answer.
var linkPattern = regexp.MustCompile(`https?://[^"\s\\]+`)

// onlyChatLinks fails when an answer holds a link other than a chat page
// of the knowledge base (no file, download or signed link).
func onlyChatLinks(t *testing.T, text string) {
	t.Helper()
	for _, link := range linkPattern.FindAllString(text, -1) {
		if !strings.HasPrefix(link, kbWebOrigin+"/kb") {
			t.Fatalf("answer holds the link %s", link)
		}
	}
	for _, bad := range []string{"/f/kb/", "/u/kb/", "download", "object_key"} {
		if strings.Contains(text, bad) {
			t.Fatalf("answer holds %q: %s", bad, text)
		}
	}
}

func TestKBToolsListedOnlyWithTheirScope(t *testing.T) {
	e := newKBEnv(t, toChat...)
	if got := toolNames(t, e.client(e.owner, ScopeChatRead, ScopeChatWrite)); len(got) != 0 {
		t.Fatalf("without a kb scope: %v", got)
	}
	if got := toolNames(t, e.client(e.owner, ScopeChatRead, ScopeKBRead)); !slices.Equal(got, kbReadTools) {
		t.Fatalf("with kb:read: %v", got)
	}
	all := append(slices.Clone(kbReadTools), kbWriteTools...)
	slices.Sort(all)
	cs := e.client(e.owner, ScopeKBRead, ScopeKBWrite)
	if got := toolNames(t, cs); !slices.Equal(got, all) {
		t.Fatalf("with both: %v", got)
	}
	list, err := cs.ListTools(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, tool := range list.Tools {
		schema, err := json.Marshal(tool.InputSchema)
		if err != nil {
			t.Fatal(err)
		}
		if slices.Contains(kbWriteTools, tool.Name) && !strings.Contains(string(schema), `"op_id"`) {
			t.Fatalf("%s takes no op_id: %s", tool.Name, schema)
		}
	}
	for _, def := range kbTools() {
		want := ScopeKBWrite
		if slices.Contains(kbReadTools, def.name) {
			want = ScopeKBRead
		}
		if def.scope != want {
			t.Fatalf("%s scope %s, want %s", def.name, def.scope, want)
		}
	}
	// Off with KB_ENABLED: no kb tool, whatever the token holds.
	off := &Handler{cfg: Config{}, toolScopes: map[string]string{}, schemas: mcp.NewSchemaCache()}
	if got := toolNames(t, connectClient(t, off, caller{token: auth.AccessToken{Scopes: kbScopes}})); len(got) != 0 {
		t.Fatalf("knowledge base off: %v", got)
	}
}

func TestKBToolCallStepsUpToTheKBScopeWithoutPublishingIt(t *testing.T) {
	e := newKBEnv(t, toChat...)
	body := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"kb_save_note","arguments":{}}}`
	r := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(body))
	w := httptest.NewRecorder()
	if e.h.checkToolScope(w, r, auth.AccessToken{Scopes: []string{ScopeChatRead, ScopeKBRead}}) {
		t.Fatal("a kb:write tool went on with kb:read only")
	}
	if w.Code != http.StatusForbidden || !strings.Contains(w.Header().Get("WWW-Authenticate"), `scope="chat:read kb:read kb:write"`) {
		t.Fatalf("status %d, challenge %q", w.Code, w.Header().Get("WWW-Authenticate"))
	}

	// The metadata publishes the chat scopes only.
	w = httptest.NewRecorder()
	e.h.serveMetadata(w, httptest.NewRequest(http.MethodGet, metadataResourcePath, nil))
	var meta resourceMetadata
	if err := json.Unmarshal(w.Body.Bytes(), &meta); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(meta.ScopesSupported, allScopes) || strings.Contains(w.Body.String(), "kb:") {
		t.Fatalf("published scopes %v", meta.ScopesSupported)
	}
	if !slices.Contains(e.h.knownScopes(), ScopeKBWrite) {
		t.Fatal("a token with only kb scopes is refused while the knowledge base is on")
	}
}

func TestKBReadToolsLeaveOutWhatAIMayNotRead(t *testing.T) {
	e := newKBEnv(t, toChat...)
	ctx := context.Background()
	me := kb.Viewer{UserID: e.owner}
	shown, err := e.kb.CreateDocument(ctx, me, kb.NewDocument{Title: "Zebra shown", Markdown: "zebra stripes", Kind: "note", Lang: "vi"}, "")
	if err != nil {
		t.Fatal(err)
	}
	// Saved from a chat the user then hid from AI: hidden from AI too.
	e.exec(`INSERT INTO chats (id, tenant_id, type, creator_id) VALUES (5002, $1, 'group', $2)`, kbTenant, e.owner)
	e.exec(`INSERT INTO chat_members (chat_id, user_id) VALUES (5002, $1)`, e.owner)
	e.exec(`INSERT INTO messages (chat_id, seq, id, from_id, text) VALUES (5002, 1, 5002001, $1, 'Zebra hidden secret')`, e.owner)
	saved, err := e.kb.SaveFromMessage(ctx, me, kb.SaveMessage{ChatID: 5002, Seq: 1}, "")
	if err != nil {
		t.Fatal(err)
	}
	hidden := saved.Document
	e.exec(`UPDATE chat_members SET hidden_from_ai = true WHERE chat_id = 5002 AND user_id = $1`, e.owner)
	theirs, err := e.kb.CreateDocument(ctx, kb.Viewer{UserID: e.other}, kb.NewDocument{Title: "Zebra theirs", Markdown: "zebra", Kind: "note", Lang: "vi"}, "")
	if err != nil {
		t.Fatal(err)
	}
	cs := e.client(e.owner, ScopeKBRead)

	out, text := mustCall(t, cs, "kb_search", map[string]any{"query": "zebra"})
	results, _ := out["results"].([]any)
	if out["scope"] != "mine" || len(results) != 1 || !strings.Contains(text, shown.ID) || strings.Contains(text, hidden.ID) {
		t.Fatalf("search %s", text)
	}
	onlyChatLinks(t, text)
	if first, _ := results[0].(map[string]any); first["url"] != kbWebOrigin+"/kb/d/"+shown.ID {
		t.Fatalf("result url %v", first["url"])
	}

	_, text = mustCall(t, cs, "kb_get_document", map[string]any{"id": kbWebOrigin + "/kb/d/" + shown.ID})
	if !strings.Contains(text, "zebra stripes") {
		t.Fatalf("get %s", text)
	}
	onlyChatLinks(t, text)
	wantToolError(t, cs, "kb_get_document", map[string]any{"id": hidden.ID}, "kb_not_found")
	wantToolError(t, cs, "kb_get_document", map[string]any{"id": theirs.ID}, "kb_not_found")
	wantToolError(t, cs, "kb_open_original", map[string]any{"id": hidden.ID}, "kb_not_found")

	out, text = mustCall(t, cs, "kb_open_original", map[string]any{"id": shown.ID})
	if out["document_id"] != shown.ID || strings.Contains(text, "zebra") || strings.Contains(text, "http") {
		t.Fatalf("open original %s", text)
	}
	for _, name := range []string{"kb_recent", "kb_list_documents", "kb_memory_index"} {
		_, text := mustCall(t, cs, name, map[string]any{})
		if strings.Contains(text, hidden.ID) || strings.Contains(text, theirs.ID) {
			t.Fatalf("%s lists what AI may not read: %s", name, text)
		}
		onlyChatLinks(t, text)
	}
}

func TestKBWritesRefusedWhileReadOnly(t *testing.T) {
	e := newKBEnv(t, kb.StateLegacy, kb.StateFrozen, kb.StateChatRead)
	cs := e.client(e.owner, ScopeKBRead, ScopeKBWrite)
	args := map[string]any{"title": "Ghi chú", "markdown": "nội dung"}
	preview, _ := mustCall(t, cs, "kb_save_note", args)
	args["confirm_token"] = preview["confirm_token"]
	wantToolError(t, cs, "kb_save_note", args, "kb_read_only")
	wantToolError(t, cs, "kb_remember", map[string]any{"topic": "Máy", "fact": "Dùng Mac mini."}, "kb_read_only")
	wantToolError(t, cs, "kb_memory_apply", map[string]any{"changes": []any{map[string]any{
		"kind": "remove_line", "topic_id": "00000000-0000-4000-8000-000000000001", "topic": "Máy", "version": 1,
		"lines": []int{1}, "before": []string{"- x"}, "reason": "trùng",
		"evidence": []any{map[string]any{"topic_id": "00000000-0000-4000-8000-000000000001", "version": 1, "line": 2, "text": "- x"}},
	}}}, "kb_read_only")
}

func TestKBWritesInChat(t *testing.T) {
	e := newKBEnv(t, toChat...)
	ctx := context.Background()
	cs := e.client(e.owner, ScopeKBRead, ScopeKBWrite)

	// Two calls; a retry with the same op_id writes nothing more.
	args := map[string]any{"title": "Quy ước", "markdown": "Commit theo conventional."}
	preview, text := mustCall(t, cs, "kb_save_note", args)
	if preview["confirm_token"] == nil || !strings.Contains(text, "Nothing is saved yet") {
		t.Fatalf("preview %s", text)
	}
	args["confirm_token"], args["op_id"] = preview["confirm_token"], "tunelo:op-1"
	saved, text := mustCall(t, cs, "kb_save_note", args)
	onlyChatLinks(t, text)
	doc, _ := saved["document"].(map[string]any)
	id, _ := doc["id"].(string)
	// The same confirmed call again (its answer lost) gets the first answer,
	// though its token is spent; without the op_id the token is refused.
	if replay, text := mustCall(t, cs, "kb_save_note", args); replay["saved"] != true {
		t.Fatalf("replay %s", text)
	} else if d, _ := replay["document"].(map[string]any); d["id"] != id {
		t.Fatalf("replay saved %v, want %s", d["id"], id)
	}
	noOp := map[string]any{"title": args["title"], "markdown": args["markdown"], "confirm_token": args["confirm_token"]}
	wantToolError(t, cs, "kb_save_note", noOp, "confirm_token_used")
	again, _ := mustCall(t, cs, "kb_save_note", map[string]any{"title": "Quy ước", "markdown": "Commit theo conventional."})
	args["confirm_token"] = again["confirm_token"]
	retried, _ := mustCall(t, cs, "kb_save_note", args)
	if d, _ := retried["document"].(map[string]any); d["id"] != id {
		t.Fatalf("retry saved %v, want %s", d["id"], id)
	}
	if mine, err := e.kb.ListMyDocuments(ctx, kb.Viewer{UserID: e.owner}, ""); err != nil || len(mine) != 1 {
		t.Fatalf("%d notes after a retry (%v)", len(mine), err)
	}

	// update_note previews, then appends from the version it previewed.
	upd := map[string]any{"id": id, "mode": "append", "markdown": "Ký tên rõ ràng."}
	p, _ := mustCall(t, cs, "kb_update_note", upd)
	upd["confirm_token"], upd["op_id"] = p["confirm_token"], "tunelo:op-3"
	if out, text := mustCall(t, cs, "kb_update_note", upd); out["version"] != float64(2) {
		t.Fatalf("update %s", text)
	}
	// Retried after a lost answer: the first answer, nothing appended twice.
	if out, text := mustCall(t, cs, "kb_update_note", upd); out["version"] != float64(2) || out["changed"] != true {
		t.Fatalf("update retry %s", text)
	}
	if docs, err := e.kb.ForAI(ctx, kb.Viewer{UserID: e.owner}, kb.AIPathMCP, []string{id}); err != nil || len(docs) != 1 ||
		strings.Count(docs[0].Text, "Ký tên rõ ràng.") != 1 {
		t.Fatalf("note after a retried update %+v %v", docs, err)
	}
	// A spent token for another change is still refused.
	other := map[string]any{"id": id, "mode": "append", "markdown": "Khác.", "confirm_token": p["confirm_token"], "op_id": "tunelo:op-3"}
	wantToolError(t, cs, "kb_update_note", other, "confirm_token_invalid")

	// Remember answers an undo link into the chat.
	out, text := mustCall(t, cs, "kb_remember", map[string]any{"topic": "Máy", "fact": "Dùng Mac mini."})
	if undo, _ := out["undo_url"].(string); !strings.HasPrefix(undo, kbWebOrigin+"/kb/memory?undo=") || out["action"] != "created" {
		t.Fatalf("remember %s", text)
	}
	onlyChatLinks(t, text)
	// A retry answers without the undo token, which is stored nowhere.
	rem := map[string]any{"topic": "Máy", "fact": "Có PC Windows.", "op_id": "tunelo:op-4"}
	first, _ := mustCall(t, cs, "kb_remember", rem)
	retry, text := mustCall(t, cs, "kb_remember", rem)
	if retry["memory_id"] != first["memory_id"] || retry["undo_url"] != kbWebOrigin+"/kb/memory" || retry["undo_note"] == nil {
		t.Fatalf("remember retry %s", text)
	}

	// Only kb_remember writes the memory: no note saved into it, no topic
	// changed by the generic tools.
	colls, err := e.kb.CollectionsForAI(ctx, kb.Viewer{UserID: e.owner}, kb.AIPathMCP)
	if err != nil {
		t.Fatal(err)
	}
	memory := ""
	for _, c := range colls {
		if c.Purpose == kb.MemoryPurpose {
			memory = c.ID
		}
	}
	topicID, _ := first["memory_id"].(string)
	// A system collection's id names no tag: refused, nothing saved into it.
	wantToolError(t, cs, "kb_save_note", map[string]any{"title": "x", "markdown": "y", "space": memory}, "invalid_arguments")
	wantToolError(t, cs, "kb_update_note", map[string]any{"id": topicID, "mode": "append", "markdown": "y"}, "kb_memory_remember_only")

	// A chat the user hid from AI is refused before kb sees it.
	e.exec(`INSERT INTO chats (id, tenant_id, type, creator_id) VALUES (5001, $1, 'group', $2)`, kbTenant, e.owner)
	e.exec(`INSERT INTO chat_members (chat_id, user_id, hidden_from_ai) VALUES (5001, $1, true)`, e.owner)
	e.exec(`INSERT INTO messages (chat_id, seq, id, from_id, text) VALUES (5001, 1, 5001001, $1, 'hello')`, e.owner)
	wantToolError(t, cs, "kb_remember", map[string]any{"topic": "Nhóm", "fact": "Họp thứ Hai.", "chat_id": 5001}, "chat_hidden_from_ai")
	wantToolError(t, cs, "kb_memory_index", map[string]any{"chat_id": 5001}, "chat_hidden_from_ai")
	wantToolError(t, cs, "kb_save_message", map[string]any{"chat_id": 5001, "seq": 1}, "chat_hidden_from_ai")

	// The same message, once the chat is shown to AI, is saved with a link.
	e.exec(`UPDATE chat_members SET hidden_from_ai = false WHERE chat_id = 5001`)
	_, text = mustCall(t, cs, "kb_save_message", map[string]any{"chat_id": 5001, "seq": 1, "op_id": "tunelo:op-2"})
	if !strings.Contains(text, `"title":"hello"`) {
		t.Fatalf("save message %s", text)
	}
	onlyChatLinks(t, text)
}

// People's collections are gone (ADR 0044): the deprecated collection and
// space inputs name a tag, by name or by the id of a former collection.
func TestKBFormerCollectionsAreTags(t *testing.T) {
	e := newKBEnv(t, toChat...)
	cs := e.client(e.owner, ScopeKBRead, ScopeKBWrite)

	args := map[string]any{"title": "Mạng nội bộ", "markdown": "VLAN 10.", "space": "  Hạ  tầng "}
	preview, text := mustCall(t, cs, "kb_save_note", args)
	if p, _ := preview["preview"].(map[string]any); !strings.Contains(text, `"tags":["Hạ tầng"]`) || p == nil {
		t.Fatalf("preview %s", text)
	}
	args["confirm_token"] = preview["confirm_token"]
	saved, text := mustCall(t, cs, "kb_save_note", args)
	doc, _ := saved["document"].(map[string]any)
	id, _ := doc["id"].(string)
	if tags, _ := doc["tags"].([]any); len(tags) != 1 || tags[0] != "Hạ tầng" {
		t.Fatalf("saved %s", text)
	}

	for _, in := range []map[string]any{
		{"collection": "hạ tầng"},
		{"collection": "Hạ tầng", "tag": "HẠ TẦNG"},
		{"tag": "Hạ tầng"},
	} {
		out, text := mustCall(t, cs, "kb_list_documents", in)
		if docs, _ := out["documents"].([]any); len(docs) != 1 || !strings.Contains(text, id) {
			t.Fatalf("list %v: %s", in, text)
		}
	}
	if out, text := mustCall(t, cs, "kb_search", map[string]any{"query": "VLAN", "space": "Hạ tầng"}); !strings.Contains(text, id) || out["results"] == nil {
		t.Fatalf("search in a former collection by name: %s", text)
	}
	if out, text := mustCall(t, cs, "kb_list_documents", map[string]any{"collection": "Khác"}); strings.Contains(text, id) || out["documents"] == nil {
		t.Fatalf("another tag lists it: %s", text)
	}
	wantToolError(t, cs, "kb_list_documents", map[string]any{"collection": "Hạ tầng", "tag": "Khác"}, "invalid_arguments")
	// An id no former collection of the user's had is refused, never ignored
	// (the kb package tests how a known one maps to its tag).
	wantToolError(t, cs, "kb_list_documents", map[string]any{"collection": kbWebOrigin + "/kb/c/00000000-0000-4000-8000-0000000000aa"}, "invalid_arguments")
}

// TestKBViewLinksOpenLivePages: a document's place links to a page the web
// still has; the collection and Library pages are gone (ADR 0044), so «AI
// ghi» opens its section of «Trí nhớ AI», a memory topic that page, and a
// Library article the search.
func TestKBViewLinksOpenLivePages(t *testing.T) {
	ts := &toolset{h: &Handler{webOrigin: kbWebOrigin}}
	inbox := kb.AICollection{Collection: kb.Collection{ID: "c-inbox", Name: "AI ghi", Purpose: kb.AIInboxPurpose}}
	topic := kb.AICollection{Collection: kb.Collection{ID: "c-topic", ParentID: "c-memory", Name: "Máy"}}
	colls := map[string]kb.AICollection{inbox.ID: inbox, topic.ID: topic}
	for _, tc := range []struct {
		doc  kb.Document
		want string
	}{
		{kb.Document{ID: "d1", CollectionID: inbox.ID}, kbWebOrigin + "/kb/memory#ai-inbox"},
		{kb.Document{ID: "d2", CollectionID: topic.ID}, kbWebOrigin + "/kb/memory"},
		{kb.Document{ID: "d3", Scope: kb.ScopeLibrary}, kbWebOrigin + "/kb/search"},
		{kb.Document{ID: "d4"}, kbWebOrigin + "/kb"},
	} {
		if got := ts.view(tc.doc, colls).Space.URL; got != tc.want {
			t.Errorf("%s: space url %s, want %s", tc.doc.ID, got, tc.want)
		}
	}
}
