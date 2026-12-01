package api_test

import (
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"connectrpc.com/connect"
)

// The memory over RPC: settings of the user only, an unknown undo token,
// and forgetting (package kb tests the topics and undos themselves).
func TestKBMemory(t *testing.T) {
	ke := newKBEnv(t, kbToChat...)
	ctx := t.Context()
	owner := ke.kbUser(t, "kbmemory")
	other := ke.kbUser(t, "kbmemother")

	mem, err := owner.kb.GetKbMemory(ctx, connect.NewRequest(&appv1.GetKbMemoryRequest{}))
	if err != nil || len(mem.Msg.GetTopics()) != 0 || mem.Msg.GetPaused() {
		t.Fatalf("a memory never written: %v %v", mem, err)
	}

	paused := true
	set, err := owner.kb.SetKbMemorySettings(ctx, connect.NewRequest(&appv1.SetKbMemorySettingsRequest{Paused: &paused}))
	if err != nil || !set.Msg.GetPaused() || set.Msg.GetSensitive() {
		t.Fatalf("settings %v %v", set, err)
	}

	_, err = owner.kb.UndoKbMemory(ctx, connect.NewRequest(&appv1.UndoKbMemoryRequest{Token: "no-such-token"}))
	kbFails(t, err, connect.CodeNotFound, "kb_not_found", "an unknown undo token")
	if theirs, err := other.kb.GetKbMemory(ctx, connect.NewRequest(&appv1.GetKbMemoryRequest{})); err != nil || theirs.Msg.GetPaused() {
		t.Fatalf("another user's settings: %v %v", theirs, err)
	}

	forgot, err := owner.kb.ForgetKbMemory(ctx, connect.NewRequest(&appv1.ForgetKbMemoryRequest{}))
	if err != nil || forgot.Msg.GetTrashed() != 0 {
		t.Fatalf("forget %v %v", forgot, err)
	}
}

// Each outgoing [[ ]] carries its text as written.
func TestKBLinksCarryWrittenText(t *testing.T) {
	ke := newKBEnv(t, kbToChat...)
	ctx := t.Context()
	u := ke.kbUser(t, "kblinks")
	target := createNote(t, u, "Mạng nội bộ văn phòng", "x", "")
	src := createNote(t, u, "Nguồn", "Xem [[nội bộ|mạng]].", "")
	resp, err := u.kb.GetKbDocument(ctx, connect.NewRequest(&appv1.GetKbDocumentRequest{Id: src.GetId()}))
	if err != nil {
		t.Fatal(err)
	}
	out := resp.Msg.GetOutgoing()
	if len(out) != 1 || out[0].GetDocumentId() != target.GetId() || out[0].GetWritten() != "nội bộ" || out[0].GetTitle() != target.GetTitle() {
		t.Fatalf("outgoing %v", out)
	}
}
