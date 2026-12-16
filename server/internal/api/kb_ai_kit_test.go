package api_test

import (
	"encoding/json"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/kb"
	"connectrpc.com/connect"
)

// kitFiles is a small plugin named name whose skill says body.
func kitFiles(name, body string) []kb.AIKitFile {
	return []kb.AIKitFile{
		{Path: ".claude-plugin/plugin.json", Content: []byte(`{"name": "` + name + `", "description": "Demo tools", "version": "0.0.0"}`)},
		{Path: "skills/demo/SKILL.md", Content: []byte("---\nname: demo\ndescription: demo skill\n---\n" + body + "\n")},
	}
}

// The AI kit over RPC: the user's own plugins only, a proposal a machine
// left waiting decided by the user, a rejection only with a reason, and a
// proposal no machine checked never approved by the user.
func TestKBAIKit(t *testing.T) {
	ke := newKBEnv(t, kbToChat...)
	ctx := t.Context()
	owner := ke.kbUser(t, "kbkitowner")
	other := ke.kbUser(t, "kbkitother")

	empty, err := owner.kb.ListKbAIKit(ctx, connect.NewRequest(&appv1.ListKbAIKitRequest{}))
	if err != nil || len(empty.Msg.GetPlugins()) != 0 {
		t.Fatalf("no plugin yet: %v %v", empty, err)
	}
	// Sessions propose and machines check through package kb, as the MCP tools do.
	svc, err := kb.New(ke.store.Pool(), tenantID, ke.statePath)
	if err != nil {
		t.Fatal(err)
	}
	me := kb.Viewer{UserID: owner.userID}
	propose := func(base, body, op string) kb.AIKitVersion {
		t.Helper()
		p, err := svc.ProposeAIKit(ctx, me, kb.AIKitPropose{Name: "demo-tools", BaseVersion: base, Summary: "Demo change", Files: kitFiles("demo-tools", body)}, op)
		if err != nil {
			t.Fatalf("propose %s: %v", op, err)
		}
		return p
	}
	wait := func(id int64, op string) {
		t.Helper()
		if _, err := svc.ReviewAIKit(ctx, me, kb.AIKitReview{ID: id, Machine: "machine-1", Report: json.RawMessage(`{"paths":{"ok":true}}`),
			Outcome: kb.KitWait, Jev: json.RawMessage(`{"verdict":"unsure","probabilities":[0.5,0.5]}`)}, op); err != nil {
			t.Fatalf("review %s: %v", op, err)
		}
	}

	a := propose("", "a", "op-a")
	decide := func(u *kbUser, id int64, approve bool, reason, op string) (*connect.Response[appv1.DecideKbAIKitResponse], error) {
		return u.kb.DecideKbAIKit(ctx, connect.NewRequest(&appv1.DecideKbAIKitRequest{Id: id, Approve: approve, Reason: reason, OpId: op}))
	}
	_, err = decide(owner, a.ID, true, "", "op-a1")
	kbFails(t, err, connect.CodeFailedPrecondition, "kb_kit_not_pending", "approving a proposal no machine checked")

	wait(a.ID, "op-a2")
	list, err := owner.kb.ListKbAIKit(ctx, connect.NewRequest(&appv1.ListKbAIKitRequest{}))
	if err != nil || len(list.Msg.GetPlugins()) != 1 {
		t.Fatalf("plugins %v %v", list, err)
	}
	if p := list.Msg.GetPlugins()[0]; p.GetName() != "demo-tools" || p.GetScope() != "global" || p.GetPending() != 1 || p.GetLatestVersion() != "" || p.GetCreatedAt() == 0 {
		t.Fatalf("plugin %v", p)
	}
	hist, err := owner.kb.GetKbAIKitHistory(ctx, connect.NewRequest(&appv1.GetKbAIKitHistoryRequest{Name: "demo-tools"}))
	if err != nil || len(hist.Msg.GetVersions()) != 1 {
		t.Fatalf("history %v %v", hist, err)
	}
	if v := hist.Msg.GetVersions()[0]; v.GetId() != a.ID || v.GetStatus() != kb.KitProposed || v.GetReviewedBy() != "machine-1" ||
		v.GetCheckReportJson() == "" || v.GetJevJson() == "" || v.GetProposedAt() == 0 || v.GetDecidedAt() != 0 {
		t.Fatalf("waiting proposal %v", v)
	}

	// Another user sees none of it and cannot decide.
	if theirs, err := other.kb.ListKbAIKit(ctx, connect.NewRequest(&appv1.ListKbAIKitRequest{})); err != nil || len(theirs.Msg.GetPlugins()) != 0 {
		t.Fatalf("another user's plugins: %v %v", theirs, err)
	}
	_, err = other.kb.GetKbAIKitHistory(ctx, connect.NewRequest(&appv1.GetKbAIKitHistoryRequest{Name: "demo-tools"}))
	kbFails(t, err, connect.CodeNotFound, "kb_not_found", "another user's history")
	_, err = decide(other, a.ID, true, "", "op-x")
	kbFails(t, err, connect.CodeNotFound, "kb_not_found", "another user decides")

	_, err = decide(owner, a.ID, false, "  ", "op-a3")
	kbFails(t, err, connect.CodeInvalidArgument, "kb_invalid", "a rejection without a reason")

	approved, err := decide(owner, a.ID, true, "", "op-a4")
	if err != nil || approved.Msg.GetVersion().GetVersion() != "1.0.0" || approved.Msg.GetVersion().GetDecision() != "owner" ||
		approved.Msg.GetVersion().GetDecidedAt() == 0 {
		t.Fatalf("approved %v %v", approved, err)
	}
	if again, err := decide(owner, a.ID, true, "", "op-a4"); err != nil || again.Msg.GetVersion().GetVersion() != "1.0.0" {
		t.Fatalf("the same op again: %v %v", again, err)
	}

	b := propose("1.0.0", "b", "op-b")
	wait(b.ID, "op-b1")
	rejected, err := decide(owner, b.ID, false, "not now", "op-b2")
	if err != nil || rejected.Msg.GetVersion().GetStatus() != kb.KitRejected || rejected.Msg.GetVersion().GetReason() != "not now" {
		t.Fatalf("rejected %v %v", rejected, err)
	}
	_, err = decide(owner, b.ID, false, "again", "op-b3")
	kbFails(t, err, connect.CodeFailedPrecondition, "kb_kit_not_pending", "deciding twice")
}
