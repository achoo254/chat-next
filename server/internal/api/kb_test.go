package api_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/gen/app/v1/appv1connect"
	"app.local/server/internal/api"
	"app.local/server/internal/config"
	"app.local/server/internal/kb"
	"app.local/server/internal/media"
	"app.local/server/internal/store"
	"connectrpc.com/connect"
	"github.com/jackc/pgx/v5"
	"google.golang.org/protobuf/encoding/protojson"
)

// kbEnv is a server with media on a temporary directory and the knowledge
// base on, its switch at a chosen state; operator is listed in
// CHAT_OPERATOR_USER_IDS.
type kbEnv struct {
	*mediaEnv
	dbURL     string
	statePath string
	operator  int64
}

// kbRecipient makes an OpenPGP key for the privacy log and returns its
// public key file; the secret key is thrown away, as on the server.
func kbRecipient(t *testing.T) string {
	t.Helper()
	if _, err := exec.LookPath("gpg"); err != nil {
		t.Fatalf("gpg is needed for the privacy log: %v", err)
	}
	// A short home: the gpg agent's socket must fit.
	home, err := os.MkdirTemp("/tmp", "kbgpg")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = exec.Command("gpgconf", "--homedir", home, "--kill", "all").Run()
		_ = os.RemoveAll(home)
	})
	gpg := []string{"--homedir", home, "--batch", "--quiet", "--pinentry-mode", "loopback", "--passphrase", ""}
	if out, err := exec.Command("gpg", append(gpg, "--quick-generate-key", "api privacy log", "future-default", "default", "never")...).CombinedOutput(); err != nil {
		t.Fatalf("gpg key: %v %s", err, out)
	}
	pub := filepath.Join(t.TempDir(), "recipient.asc")
	if out, err := exec.Command("gpg", append(gpg, "--armor", "--output", pub, "--export")...).CombinedOutput(); err != nil {
		t.Fatalf("gpg export: %v %s", err, out)
	}
	return pub
}

func newKBEnv(t *testing.T, states ...kb.State) *kbEnv {
	t.Helper()
	ke := &kbEnv{mediaEnv: &mediaEnv{root: t.TempDir()}, statePath: filepath.Join(t.TempDir(), "switch.json")}
	fsys, err := media.NewFilesystem(ke.root)
	if err != nil {
		t.Fatal(err)
	}
	recipient := kbRecipient(t)
	logDir := filepath.Join(t.TempDir(), "privacy-log")
	ke.env = newEnvWith(t, func(st *store.Store) {
		ctx := context.Background()
		ke.dbURL = st.Pool().Config().ConnString()
		if err := kb.Migrate(ctx, ke.dbURL, slog.New(slog.NewTextHandler(io.Discard, nil))); err != nil {
			t.Fatal(err)
		}
		ke.moveSwitch(t, func(sw *kb.Switch) { sw.State = kb.StateLegacy })
		for _, s := range states {
			ke.moveSwitch(t, func(sw *kb.Switch) { sw.State = s })
		}
		op, err := st.UpsertIdPUser(ctx, tenantID, store.IdPProfile{Sub: "acc_kbop", PreferredUsername: "kbop", Name: "KBOP"})
		if err != nil {
			t.Fatal(err)
		}
		ke.operator = op.ID
	}, func(c *config.Config, o *api.Options) {
		c.Media = &config.Media{
			Storage: config.StorageFilesystem, Root: ke.root, PublicURL: mustURL(t, "https://"+mediaHost), UploadMaxBytes: 64 << 20,
			UserQuotaBytes: 128 << 20, UploadMode: config.UploadProxy,
		}
		o.MediaObjects = fsys
		c.KBEnabled, c.KBStateFile, c.KBPrivacyLogDir, c.KBPrivacyLogRecipient = true, ke.statePath, logDir, recipient
		c.OperatorUserIDs = []int64{ke.operator}
	})
	return ke
}

var kbToChat = []kb.State{kb.StateFrozen, kb.StateChatRead, kb.StateChat}

func (ke *kbEnv) moveSwitch(t *testing.T, change func(*kb.Switch)) {
	t.Helper()
	connect := func(ctx context.Context) (*pgx.Conn, error) { return pgx.Connect(ctx, ke.dbURL) }
	if err := kb.Change(context.Background(), connect, ke.statePath, func(sw kb.Switch) (kb.Switch, error) {
		change(&sw)
		return sw, nil
	}); err != nil {
		t.Fatalf("switch: %v", err)
	}
}

// kbUser is a signed-in user with a knowledge base client.
type kbUser struct {
	*chatClients
	kb appv1connect.KbServiceClient
}

func (e *env) kbUser(t *testing.T, username string) *kbUser {
	t.Helper()
	m := e.member(t, username)
	return &kbUser{chatClients: m, kb: appv1connect.NewKbServiceClient(m.http, e.srv.URL+"/rpc", withOrigin(e.srv.URL))}
}

// kbFails checks that err is a Connect error of code whose message starts
// with word.
func kbFails(t *testing.T, err error, code connect.Code, word, what string) {
	t.Helper()
	var ce *connect.Error
	if !errors.As(err, &ce) || ce.Code() != code || !strings.HasPrefix(ce.Message(), word) {
		t.Fatalf("%s: got %v, want %s %s", what, err, code, word)
	}
}

func createNote(t *testing.T, u *kbUser, title, markdown, opID string) *appv1.KbDocument {
	t.Helper()
	resp, err := u.kb.CreateKbDocument(t.Context(), connect.NewRequest(&appv1.CreateKbDocumentRequest{
		Title: title, Markdown: markdown, Kind: appv1.KbDocumentKind_KB_DOCUMENT_KIND_NOTE, Lang: "vi", OpId: opID,
	}))
	if err != nil {
		t.Fatalf("create %s: %v", title, err)
	}
	return resp.Msg.GetDocument()
}

func TestKBDisabled(t *testing.T) {
	e := newMediaEnv(t, config.StorageFilesystem, nil)
	u := e.kbUser(t, "kboff")
	_, err := u.kb.GetKbStatus(t.Context(), connect.NewRequest(&appv1.GetKbStatusRequest{}))
	kbFails(t, err, connect.CodeFailedPrecondition, "kb_disabled", "status with the knowledge base off")
	_, err = u.kb.CreateKbDocument(t.Context(), connect.NewRequest(&appv1.CreateKbDocumentRequest{Title: "x", Kind: appv1.KbDocumentKind_KB_DOCUMENT_KIND_NOTE, Lang: "vi"}))
	kbFails(t, err, connect.CodeFailedPrecondition, "kb_disabled", "create with the knowledge base off")
	// No knowledge base path answers on the media host.
	resp := e.fetch(t, http.MethodGet, "https://"+mediaHost+"/f/kb/anything", nil, nil)
	if body := readBody(t, resp); resp.StatusCode < 400 || strings.Contains(body, "kb_") {
		t.Fatalf("media host with the knowledge base off: %d %q", resp.StatusCode, body)
	}
}

func TestKBRights(t *testing.T) {
	ke := newKBEnv(t, kbToChat...)
	ctx := t.Context()
	owner := ke.kbUser(t, "kbowner")
	other := ke.kbUser(t, "kbother")
	op := ke.kbUser(t, "kbop")
	if op.userID != ke.operator {
		t.Fatalf("operator account %d, want %d", op.userID, ke.operator)
	}

	st, err := owner.kb.GetKbStatus(ctx, connect.NewRequest(&appv1.GetKbStatusRequest{}))
	if err != nil || st.Msg.GetState() != appv1.KbState_KB_STATE_CHAT || !st.Msg.GetReadable() || !st.Msg.GetWritable() ||
		!st.Msg.GetShared() || st.Msg.GetHold() || !st.Msg.GetFilesEnabled() || st.Msg.GetMaxFileBytes() != kb.MaxFileBytes {
		t.Fatalf("status: %v %v", st, err)
	}

	doc := createNote(t, owner, "Riêng tư", "Xem [[Khác]]", "")
	if doc.GetOwnerId() != owner.userID || doc.GetScope() != appv1.KbScope_KB_SCOPE_PERSONAL || doc.GetVersion() != 1 {
		t.Fatalf("created: %v", doc)
	}
	got, err := owner.kb.GetKbDocument(ctx, connect.NewRequest(&appv1.GetKbDocumentRequest{Id: doc.GetId()}))
	if err != nil || got.Msg.GetMarkdown() != "Xem [[Khác]]" || len(got.Msg.GetOutgoing()) != 1 || got.Msg.GetOutgoing()[0].GetDocumentId() != "" {
		t.Fatalf("owner reads: %v %v", got, err)
	}
	// Another user and an operator alike: not found, read or write.
	for _, u := range []*kbUser{other, op} {
		_, err := u.kb.GetKbDocument(ctx, connect.NewRequest(&appv1.GetKbDocumentRequest{Id: doc.GetId()}))
		kbFails(t, err, connect.CodeNotFound, "kb_not_found", "a private document read by another")
		_, err = u.kb.EditKbDocument(ctx, connect.NewRequest(&appv1.EditKbDocumentRequest{Id: doc.GetId(), BaseVersion: 1, Title: "x", Markdown: "x"}))
		kbFails(t, err, connect.CodeNotFound, "kb_not_found", "a private document edited by another")
		_, err = u.kb.TrashKbDocument(ctx, connect.NewRequest(&appv1.TrashKbDocumentRequest{Id: doc.GetId()}))
		kbFails(t, err, connect.CodeNotFound, "kb_not_found", "a private document trashed by another")
		_, err = u.kb.ListKbVersions(ctx, connect.NewRequest(&appv1.ListKbVersionsRequest{Id: doc.GetId()}))
		kbFails(t, err, connect.CodeNotFound, "kb_not_found", "versions of a private document")
		list, err := u.kb.ListKbDocuments(ctx, connect.NewRequest(&appv1.ListKbDocumentsRequest{}))
		if err != nil || len(list.Msg.GetDocuments()) != 0 {
			t.Fatalf("another's list: %v %v", list, err)
		}
	}
	// Public documents of others are read (never changed) under the same
	// rule; sharing has no call yet, so package kb's tests cover it.
	_, err = other.kb.SetKbPinned(ctx, connect.NewRequest(&appv1.SetKbPinnedRequest{Id: doc.GetId(), Pinned: true}))
	kbFails(t, err, connect.CodeNotFound, "kb_not_found", "pin another's private document")
	if _, err := owner.kb.SetKbPinned(ctx, connect.NewRequest(&appv1.SetKbPinnedRequest{Id: doc.GetId(), Pinned: true, OpId: "op-pin"})); err != nil {
		t.Fatalf("pin: %v", err)
	}
	pins, err := owner.kb.ListKbPins(ctx, connect.NewRequest(&appv1.ListKbPinsRequest{}))
	if err != nil || len(pins.Msg.GetDocuments()) != 1 {
		t.Fatalf("pins: %v %v", pins, err)
	}

	// A guest has no session: nothing answers.
	guest := appv1connect.NewKbServiceClient(ke.browser(t), ke.srv.URL+"/rpc", withOrigin(ke.srv.URL))
	_, err = guest.GetKbDocument(ctx, connect.NewRequest(&appv1.GetKbDocumentRequest{Id: doc.GetId()}))
	if codeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("guest: %v", err)
	}

	// The owner's own shelves, collections, tags and trash.
	coll, err := owner.kb.CreateKbCollection(ctx, connect.NewRequest(&appv1.CreateKbCollectionRequest{Name: "Nhà cửa"}))
	if err != nil {
		t.Fatal(err)
	}
	sub, err := owner.kb.CreateKbCollection(ctx, connect.NewRequest(&appv1.CreateKbCollectionRequest{Name: "Bếp", ParentId: coll.Msg.GetCollection().GetId()}))
	if err != nil || sub.Msg.GetCollection().GetParentId() != coll.Msg.GetCollection().GetId() {
		t.Fatalf("nested collection: %v %v", sub, err)
	}
	moved, err := owner.kb.MoveKbDocument(ctx, connect.NewRequest(&appv1.MoveKbDocumentRequest{Id: doc.GetId(), CollectionId: sub.Msg.GetCollection().GetId(), SortOrder: 3}))
	if err != nil || moved.Msg.GetDocument().GetCollectionId() != sub.Msg.GetCollection().GetId() || moved.Msg.GetDocument().GetSortOrder() != 3 ||
		moved.Msg.GetDocument().GetScope() != appv1.KbScope_KB_SCOPE_PERSONAL {
		t.Fatalf("move: %v %v", moved, err)
	}
	if _, err := owner.kb.SetKbDocumentScope(ctx, connect.NewRequest(&appv1.SetKbDocumentScopeRequest{Id: doc.GetId(), Scope: appv1.KbScope_KB_SCOPE_LIBRARY})); err != nil {
		t.Fatal(err)
	}
	tagged, err := owner.kb.SetKbDocumentTags(ctx, connect.NewRequest(&appv1.SetKbDocumentTagsRequest{Id: doc.GetId(), Tags: []string{"bếp", "Bếp", " sửa  chữa "}}))
	if err != nil || strings.Join(tagged.Msg.GetDocument().GetTags(), ",") != "bếp,sửa chữa" {
		t.Fatalf("tags: %v %v", tagged, err)
	}
	library, err := owner.kb.ListKbDocuments(ctx, connect.NewRequest(&appv1.ListKbDocumentsRequest{Scope: appv1.KbScope_KB_SCOPE_LIBRARY}))
	if err != nil || len(library.Msg.GetDocuments()) != 1 {
		t.Fatalf("library: %v %v", library, err)
	}
	personal, err := owner.kb.ListKbDocuments(ctx, connect.NewRequest(&appv1.ListKbDocumentsRequest{Scope: appv1.KbScope_KB_SCOPE_PERSONAL}))
	if err != nil || len(personal.Msg.GetDocuments()) != 0 {
		t.Fatalf("personal: %v %v", personal, err)
	}
	trashed, err := owner.kb.TrashKbDocument(ctx, connect.NewRequest(&appv1.TrashKbDocumentRequest{Id: doc.GetId()}))
	if err != nil || trashed.Msg.GetDocument().GetDeletedAt() == 0 ||
		trashed.Msg.GetDocument().GetPurgeAt()-trashed.Msg.GetDocument().GetDeletedAt() != kb.TrashDays*24*3600 {
		t.Fatalf("trash: %v %v", trashed, err)
	}
	trash, err := owner.kb.ListKbTrash(ctx, connect.NewRequest(&appv1.ListKbTrashRequest{}))
	if err != nil || len(trash.Msg.GetDocuments()) != 1 {
		t.Fatalf("trash list: %v %v", trash, err)
	}
	restored, err := owner.kb.RestoreKbDocument(ctx, connect.NewRequest(&appv1.RestoreKbDocumentRequest{Id: doc.GetId()}))
	if err != nil || restored.Msg.GetDocument().GetDeletedAt() != 0 || restored.Msg.GetDocument().GetScope() != appv1.KbScope_KB_SCOPE_LIBRARY {
		t.Fatalf("restore: %v %v", restored, err)
	}
	if _, err := owner.kb.TrashKbDocument(ctx, connect.NewRequest(&appv1.TrashKbDocumentRequest{Id: doc.GetId()})); err != nil {
		t.Fatal(err)
	}
	_, err = other.kb.PurgeKbDocument(ctx, connect.NewRequest(&appv1.PurgeKbDocumentRequest{Id: doc.GetId()}))
	kbFails(t, err, connect.CodeNotFound, "kb_not_found", "another purges")
	if _, err := owner.kb.PurgeKbDocument(ctx, connect.NewRequest(&appv1.PurgeKbDocumentRequest{Id: doc.GetId()})); err != nil {
		t.Fatal(err)
	}
	_, err = owner.kb.GetKbDocument(ctx, connect.NewRequest(&appv1.GetKbDocumentRequest{Id: doc.GetId()}))
	kbFails(t, err, connect.CodeNotFound, "kb_not_found", "a purged document")
	// A bad request: the field is named.
	_, err = owner.kb.CreateKbDocument(ctx, connect.NewRequest(&appv1.CreateKbDocumentRequest{Title: "x", Kind: appv1.KbDocumentKind_KB_DOCUMENT_KIND_OFFICE, Lang: "vi"}))
	kbFails(t, err, connect.CodeInvalidArgument, "kb_invalid", "create an office document by hand")
}

func TestKBConflictAndOperationIDs(t *testing.T) {
	ke := newKBEnv(t, kbToChat...)
	ctx := t.Context()
	owner := ke.kbUser(t, "kbwriter")

	first := createNote(t, owner, "Một lần", "v1", "op-create-1")
	again := createNote(t, owner, "Một lần", "v1", "op-create-1")
	if again.GetId() != first.GetId() {
		t.Fatalf("the same operation id made a second document: %s %s", first.GetId(), again.GetId())
	}
	list, err := owner.kb.ListKbDocuments(ctx, connect.NewRequest(&appv1.ListKbDocumentsRequest{}))
	if err != nil || len(list.Msg.GetDocuments()) != 1 {
		t.Fatalf("documents after a resend: %v %v", list, err)
	}
	_, err = owner.kb.CreateKbDocument(ctx, connect.NewRequest(&appv1.CreateKbDocumentRequest{
		Title: "Khác", Markdown: "v1", Kind: appv1.KbDocumentKind_KB_DOCUMENT_KIND_NOTE, Lang: "vi", OpId: "op-create-1",
	}))
	kbFails(t, err, connect.CodeInvalidArgument, "kb_op_reused", "the operation id with another request")

	edit := func(base int32, markdown, op string) (*appv1.KbDocument, error) {
		resp, err := owner.kb.EditKbDocument(ctx, connect.NewRequest(&appv1.EditKbDocumentRequest{
			Id: first.GetId(), BaseVersion: base, Title: "Một lần", Markdown: markdown, OpId: op,
		}))
		if err != nil {
			return nil, err
		}
		return resp.Msg.GetDocument(), nil
	}
	v2, err := edit(1, "v2", "op-edit-a")
	if err != nil || v2.GetVersion() != 2 {
		t.Fatalf("edit: %v %v", v2, err)
	}
	// Resent after the answer was lost: the same version, not a conflict.
	if again, err := edit(1, "v2", "op-edit-a"); err != nil || again.GetVersion() != 2 {
		t.Fatalf("resent edit: %v %v", again, err)
	}
	// Another device edits from version 1: a conflict, nothing written.
	_, err = edit(1, "v2 từ máy khác", "op-edit-b")
	kbFails(t, err, connect.CodeAborted, "kb_conflict", "an edit from an old version")
	if !strings.HasSuffix(err.Error(), "current_version=2") {
		t.Fatalf("the conflict does not name the current version: %v", err)
	}
	got, err := owner.kb.GetKbDocument(ctx, connect.NewRequest(&appv1.GetKbDocumentRequest{Id: first.GetId()}))
	if err != nil || got.Msg.GetMarkdown() != "v2" {
		t.Fatalf("the conflict wrote: %v %v", got, err)
	}
	restored, err := owner.kb.RestoreKbVersion(ctx, connect.NewRequest(&appv1.RestoreKbVersionRequest{Id: first.GetId(), Version: 1, BaseVersion: 2, OpId: "op-restore"}))
	if err != nil || restored.Msg.GetDocument().GetVersion() != 3 {
		t.Fatalf("restore version: %v %v", restored, err)
	}
	_, err = owner.kb.RestoreKbVersion(ctx, connect.NewRequest(&appv1.RestoreKbVersionRequest{Id: first.GetId(), Version: 1, BaseVersion: 2}))
	kbFails(t, err, connect.CodeAborted, "kb_conflict", "a restore from an old version")
	versions, err := owner.kb.ListKbVersions(ctx, connect.NewRequest(&appv1.ListKbVersionsRequest{Id: first.GetId()}))
	if err != nil || len(versions.Msg.GetVersions()) != 3 || versions.Msg.GetVersions()[0].GetRestoredFrom() != 1 {
		t.Fatalf("versions: %v %v", versions, err)
	}
	v1, err := owner.kb.GetKbVersion(ctx, connect.NewRequest(&appv1.GetKbVersionRequest{Id: first.GetId(), Version: 1}))
	if err != nil || v1.Msg.GetMarkdown() != "v1" {
		t.Fatalf("version 1: %v %v", v1, err)
	}
}

func TestKBSwitchRefusesWrites(t *testing.T) {
	t.Run("hold", func(t *testing.T) {
		ke := newKBEnv(t, kbToChat...)
		ctx := t.Context()
		owner := ke.kbUser(t, "kbheld")
		doc := createNote(t, owner, "Trước khi giữ", "chữ", "")
		ke.moveSwitch(t, func(sw *kb.Switch) { sw.Hold = true })

		st, err := owner.kb.GetKbStatus(ctx, connect.NewRequest(&appv1.GetKbStatusRequest{}))
		if err != nil || !st.Msg.GetHold() || !st.Msg.GetReadable() || st.Msg.GetWritable() || st.Msg.GetShared() {
			t.Fatalf("status under the hold: %v %v", st, err)
		}
		if _, err := owner.kb.GetKbDocument(ctx, connect.NewRequest(&appv1.GetKbDocumentRequest{Id: doc.GetId()})); err != nil {
			t.Fatalf("the owner reads under the hold: %v", err)
		}
		_, err = owner.kb.CreateKbDocument(ctx, connect.NewRequest(&appv1.CreateKbDocumentRequest{Title: "x", Kind: appv1.KbDocumentKind_KB_DOCUMENT_KIND_NOTE, Lang: "vi"}))
		kbFails(t, err, connect.CodeFailedPrecondition, "kb_closed", "create under the hold")
		_, err = owner.kb.EditKbDocument(ctx, connect.NewRequest(&appv1.EditKbDocumentRequest{Id: doc.GetId(), BaseVersion: 1, Title: "x", Markdown: "x"}))
		kbFails(t, err, connect.CodeFailedPrecondition, "kb_closed", "edit under the hold")
		_, err = owner.kb.SetKbPinned(ctx, connect.NewRequest(&appv1.SetKbPinnedRequest{Id: doc.GetId(), Pinned: true}))
		kbFails(t, err, connect.CodeFailedPrecondition, "kb_closed", "pin under the hold")
		_, err = owner.kb.CreateKbUpload(ctx, connect.NewRequest(&appv1.CreateKbUploadRequest{Name: "a.md"}))
		kbFails(t, err, connect.CodeFailedPrecondition, "kb_closed", "upload under the hold")
		if strings.Contains(err.Error(), "hold") {
			t.Fatalf("the refusal tells the switch's internals: %v", err)
		}
		// Reads of files go on; this one does not exist.
		_, err = owner.kb.GetKbFileUrl(ctx, connect.NewRequest(&appv1.GetKbFileUrlRequest{FileId: "00000000-0000-4000-8000-000000000000"}))
		kbFails(t, err, connect.CodeNotFound, "kb_not_found", "a file that does not exist")
	})
	t.Run("chat-read", func(t *testing.T) {
		ke := newKBEnv(t, kb.StateFrozen, kb.StateChatRead)
		ctx := t.Context()
		owner := ke.kbUser(t, "kbreadonly")
		st, err := owner.kb.GetKbStatus(ctx, connect.NewRequest(&appv1.GetKbStatusRequest{}))
		if err != nil || st.Msg.GetState() != appv1.KbState_KB_STATE_CHAT_READ || !st.Msg.GetReadable() || st.Msg.GetWritable() {
			t.Fatalf("status in chat-read: %v %v", st, err)
		}
		if _, err := owner.kb.ListKbDocuments(ctx, connect.NewRequest(&appv1.ListKbDocumentsRequest{})); err != nil {
			t.Fatalf("read in chat-read: %v", err)
		}
		_, err = owner.kb.CreateKbCollection(ctx, connect.NewRequest(&appv1.CreateKbCollectionRequest{Name: "x"}))
		kbFails(t, err, connect.CodeFailedPrecondition, "kb_closed", "write in chat-read")
	})
	t.Run("frozen", func(t *testing.T) {
		ke := newKBEnv(t, kb.StateFrozen)
		ctx := t.Context()
		owner := ke.kbUser(t, "kbfrozen")
		st, err := owner.kb.GetKbStatus(ctx, connect.NewRequest(&appv1.GetKbStatusRequest{}))
		if err != nil || st.Msg.GetState() != appv1.KbState_KB_STATE_FROZEN || st.Msg.GetReadable() || st.Msg.GetWritable() {
			t.Fatalf("status when frozen: %v %v", st, err)
		}
		_, err = owner.kb.ListKbDocuments(ctx, connect.NewRequest(&appv1.ListKbDocumentsRequest{}))
		kbFails(t, err, connect.CodeFailedPrecondition, "kb_closed", "read when frozen")
		_, err = owner.kb.CreateKbDocument(ctx, connect.NewRequest(&appv1.CreateKbDocumentRequest{Title: "x", Kind: appv1.KbDocumentKind_KB_DOCUMENT_KIND_NOTE, Lang: "vi"}))
		kbFails(t, err, connect.CodeFailedPrecondition, "kb_closed", "write when frozen")
	})
}

// kbHTTPCode reads the code of the JSON error of a media-host answer.
func kbHTTPCode(t *testing.T, resp *http.Response) string {
	t.Helper()
	body := readBody(t, resp)
	var out struct {
		Code string `json:"code"`
	}
	if err := json.Unmarshal([]byte(body), &out); err != nil {
		t.Fatalf("error body %q: %v", body, err)
	}
	return out.Code
}

func (ke *kbEnv) putFile(t *testing.T, u *kbUser, req *appv1.CreateKbUploadRequest, body []byte) (*http.Response, string) {
	t.Helper()
	created, err := u.kb.CreateKbUpload(t.Context(), connect.NewRequest(req))
	if err != nil {
		t.Fatalf("create upload %s: %v", req.GetName(), err)
	}
	if !strings.HasPrefix(created.Msg.GetUrl(), "https://"+mediaHost+"/u/kb/") {
		t.Fatalf("upload URL %s", created.Msg.GetUrl())
	}
	return ke.fetch(t, http.MethodPut, created.Msg.GetUrl(), nil, body), created.Msg.GetUrl()
}

// forgedURL changes one character of the signature at the end of a signed URL, always to
// another one. It is not the last character: that one may carry fewer than six bits, and the
// decoder ignores the rest, so another letter there can still be the same signature.
func forgedURL(url string) string {
	i := len(url) - 3
	c := byte('A')
	if url[i] == c {
		c = 'B'
	}
	return url[:i] + string(c) + url[i+1:]
}

func TestKBFilesOverHTTP(t *testing.T) {
	ke := newKBEnv(t, kbToChat...)
	ctx := t.Context()
	owner := ke.kbUser(t, "kbfiles")
	other := ke.kbUser(t, "kbfilesother")
	md := []byte("# Lịch bảo trì\n\nThay lọc nước tháng 3.\n")

	resp, url := ke.putFile(t, owner, &appv1.CreateKbUploadRequest{Name: "Lịch bảo trì.md", Size: int64(len(md))}, md)
	body := readBody(t, resp)
	if resp.StatusCode != http.StatusOK || resp.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("upload: %d %q", resp.StatusCode, body)
	}
	var up appv1.UploadKbFileResponse
	if err := protojson.Unmarshal([]byte(body), &up); err != nil {
		t.Fatalf("upload answer %q: %v", body, err)
	}
	if up.GetDocument().GetKind() != appv1.KbDocumentKind_KB_DOCUMENT_KIND_OFFICE || up.GetFile().GetSize() != int64(len(md)) ||
		up.GetDocument().GetFile().GetId() != up.GetFile().GetId() || up.GetFile().GetName() != "Lịch bảo trì.md" {
		t.Fatalf("uploaded: %v", &up)
	}
	// The same URL again (the answer was lost): the first answer, no copy.
	again := ke.fetch(t, http.MethodPut, url, nil, md)
	var up2 appv1.UploadKbFileResponse
	if err := protojson.Unmarshal([]byte(readBody(t, again)), &up2); err != nil || up2.GetFile().GetId() != up.GetFile().GetId() {
		t.Fatalf("resent upload: %v %v", &up2, err)
	}
	list, err := owner.kb.ListKbDocuments(ctx, connect.NewRequest(&appv1.ListKbDocumentsRequest{}))
	if err != nil || len(list.Msg.GetDocuments()) != 1 || list.Msg.GetDocuments()[0].GetFile().GetSize() != int64(len(md)) {
		t.Fatalf("documents after a resent upload: %v %v", list, err)
	}
	// The same bytes under a new upload: 409 with the copy, nothing stored.
	dup, _ := ke.putFile(t, owner, &appv1.CreateKbUploadRequest{Name: "bản sao.md"}, md)
	var dupBody appv1.UploadKbFileResponse
	if dup.StatusCode != http.StatusConflict {
		t.Fatalf("duplicate status %d", dup.StatusCode)
	}
	if err := protojson.Unmarshal([]byte(readBody(t, dup)), &dupBody); err != nil || len(dupBody.GetDuplicates()) != 1 || dupBody.GetDocument() != nil {
		t.Fatalf("duplicate: %v %v", &dupBody, err)
	}
	kept, _ := ke.putFile(t, owner, &appv1.CreateKbUploadRequest{Name: "bản sao.md", KeepDuplicate: true}, md)
	if kept.StatusCode != http.StatusOK {
		t.Fatalf("kept duplicate: %d %s", kept.StatusCode, readBody(t, kept))
	}
	// Content that is not what the name says.
	wrong, _ := ke.putFile(t, owner, &appv1.CreateKbUploadRequest{Name: "ảnh.pdf"}, []byte("\xff\xd8\xff\xe0 jpeg"))
	if wrong.StatusCode != http.StatusBadRequest || kbHTTPCode(t, wrong) != "kb_wrong_content" {
		t.Fatalf("wrong content: %d", wrong.StatusCode)
	}
	// Refused before any byte: a kind the knowledge base does not take, a
	// size past the bound.
	_, err = owner.kb.CreateKbUpload(ctx, connect.NewRequest(&appv1.CreateKbUploadRequest{Name: "ảnh.jpg"}))
	kbFails(t, err, connect.CodeInvalidArgument, "kb_unsupported_type", "upload a photo")
	_, err = owner.kb.CreateKbUpload(ctx, connect.NewRequest(&appv1.CreateKbUploadRequest{Name: "lớn.pdf", Size: kb.MaxFileBytes + 1}))
	kbFails(t, err, connect.CodeInvalidArgument, "kb_too_large", "upload a too large file")
	// A forged upload URL.
	forged := ke.fetch(t, http.MethodPut, forgedURL(url), nil, md)
	if forged.StatusCode != http.StatusForbidden || kbHTTPCode(t, forged) != "kb_bad_url" {
		t.Fatalf("forged upload URL: %d", forged.StatusCode)
	}

	// Download: the owner's URL, with the headers that keep a browser from
	// running it.
	fileID := up.GetFile().GetId()
	dl, err := owner.kb.GetKbFileUrl(ctx, connect.NewRequest(&appv1.GetKbFileUrlRequest{FileId: fileID}))
	if err != nil || !strings.HasPrefix(dl.Msg.GetUrl(), "https://"+mediaHost+"/f/kb/") || dl.Msg.GetFile().GetId() != fileID {
		t.Fatalf("download URL: %v %v", dl, err)
	}
	got := ke.fetch(t, http.MethodGet, dl.Msg.GetUrl(), nil, nil)
	h := got.Header
	if b := readBody(t, got); got.StatusCode != http.StatusOK || b != string(md) {
		t.Fatalf("download: %d %q", got.StatusCode, b)
	}
	if h.Get("X-Content-Type-Options") != "nosniff" || !strings.HasPrefix(h.Get("Content-Disposition"), "attachment") ||
		!strings.Contains(h.Get("Content-Security-Policy"), "sandbox") || h.Get("Content-Type") != "text/markdown; charset=utf-8" {
		t.Fatalf("download headers: %v", h)
	}
	if head := ke.fetch(t, http.MethodHead, dl.Msg.GetUrl(), nil, nil); head.StatusCode != http.StatusOK || readBody(t, head) != "" {
		t.Fatalf("HEAD: %d", head.StatusCode)
	}
	// Another user and an operator get no URL for it.
	_, err = other.kb.GetKbFileUrl(ctx, connect.NewRequest(&appv1.GetKbFileUrlRequest{FileId: fileID}))
	kbFails(t, err, connect.CodeNotFound, "kb_not_found", "another's file URL")
	op := ke.kbUser(t, "kbop")
	_, err = op.kb.GetKbFileUrl(ctx, connect.NewRequest(&appv1.GetKbFileUrlRequest{FileId: fileID}))
	kbFails(t, err, connect.CodeNotFound, "kb_not_found", "a file URL for an operator")
	// A tampered URL; an upload URL used to download; a download URL used to upload.
	tampered := ke.fetch(t, http.MethodGet, forgedURL(dl.Msg.GetUrl()), nil, nil)
	if tampered.StatusCode != http.StatusForbidden || kbHTTPCode(t, tampered) != "kb_bad_url" {
		t.Fatalf("tampered download URL: %d", tampered.StatusCode)
	}
	crossed := ke.fetch(t, http.MethodGet, strings.Replace(url, "/u/kb/", "/f/kb/", 1), nil, nil)
	if crossed.StatusCode != http.StatusForbidden {
		t.Fatalf("an upload URL downloads: %d", crossed.StatusCode)
	}
	crossedUp := ke.fetch(t, http.MethodPut, strings.Replace(dl.Msg.GetUrl(), "/f/kb/", "/u/kb/", 1), nil, md)
	if crossedUp.StatusCode != http.StatusForbidden {
		t.Fatalf("a download URL uploads: %d", crossedUp.StatusCode)
	}
	// The right is checked again at the download: a URL signed before the
	// document went to the trash opens nothing.
	if _, err := owner.kb.TrashKbDocument(ctx, connect.NewRequest(&appv1.TrashKbDocumentRequest{Id: up.GetDocument().GetId()})); err != nil {
		t.Fatal(err)
	}
	late := ke.fetch(t, http.MethodGet, dl.Msg.GetUrl(), nil, nil)
	if late.StatusCode != http.StatusNotFound || kbHTTPCode(t, late) != "kb_not_found" {
		t.Fatalf("download after the trash: %d", late.StatusCode)
	}
	// Knowledge base paths answer only on the media host.
	appHost, err := ke.browser(t).Get(ke.srv.URL + strings.TrimPrefix(dl.Msg.GetUrl(), "https://"+mediaHost))
	if err != nil {
		t.Fatal(err)
	}
	if body := readBody(t, appHost); appHost.StatusCode == http.StatusOK && body == string(md) {
		t.Fatal("a knowledge base file is served on the app host")
	}
}

func TestKBSaveFromMessage(t *testing.T) {
	ke := newKBEnv(t, kbToChat...)
	ctx := t.Context()
	a := ke.kbUser(t, "kbsaver")
	b := ke.kbUser(t, "kbpeer")
	outsider := ke.kbUser(t, "kboutsider")
	created, err := a.chats.CreatePrivate(ctx, connect.NewRequest(&appv1.CreatePrivateRequest{UserId: b.userID}))
	if err != nil {
		t.Fatal(err)
	}
	sent, err := b.messages.SendMessage(ctx, connect.NewRequest(&appv1.SendMessageRequest{ChatId: created.Msg.GetChat().GetId(), Text: "Mật khẩu wifi nhà: đổi mỗi quý"}))
	if err != nil {
		t.Fatal(err)
	}
	msg := sent.Msg.GetMessage()
	req := &appv1.SaveKbFromMessageRequest{ChatId: msg.GetChatId(), Seq: msg.GetSeq(), OpId: "op-save-1"}
	saved, err := a.kb.SaveKbFromMessage(ctx, connect.NewRequest(req))
	if err != nil || saved.Msg.GetDocument().GetTitle() != "Mật khẩu wifi nhà: đổi mỗi quý" || saved.Msg.GetFile() != nil {
		t.Fatalf("save: %v %v", saved, err)
	}
	if again, err := a.kb.SaveKbFromMessage(ctx, connect.NewRequest(req)); err != nil || again.Msg.GetDocument().GetId() != saved.Msg.GetDocument().GetId() {
		t.Fatalf("resent save: %v %v", again, err)
	}
	doc, err := a.kb.GetKbDocument(ctx, connect.NewRequest(&appv1.GetKbDocumentRequest{Id: saved.Msg.GetDocument().GetId()}))
	if err != nil || len(doc.Msg.GetSources()) != 1 || doc.Msg.GetSources()[0].GetChatId() != msg.GetChatId() || doc.Msg.GetSources()[0].GetSeq() != msg.GetSeq() {
		t.Fatalf("source: %v %v", doc, err)
	}
	_, err = outsider.kb.SaveKbFromMessage(ctx, connect.NewRequest(&appv1.SaveKbFromMessageRequest{ChatId: msg.GetChatId(), Seq: msg.GetSeq()}))
	kbFails(t, err, connect.CodeNotFound, "kb_not_found", "an outsider saves a message")
	_, err = a.kb.SaveKbFromMessage(ctx, connect.NewRequest(&appv1.SaveKbFromMessageRequest{ChatId: msg.GetChatId(), Seq: msg.GetSeq(), File: true}))
	kbFails(t, err, connect.CodeFailedPrecondition, "kb_no_file", "save the file of a text message")
}
