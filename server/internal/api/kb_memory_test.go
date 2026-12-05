package api_test

import (
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/kb"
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

// The machines syncing the memory, over RPC: the user's own only, the last
// seen first, a stage never reported as 0, and the lease holder marked.
func TestKBMemorySyncMachines(t *testing.T) {
	ke := newKBEnv(t, kbToChat...)
	ctx := t.Context()
	owner := ke.kbUser(t, "kbsyncowner")
	other := ke.kbUser(t, "kbsyncother")

	empty, err := owner.kb.ListKbMemorySyncMachines(ctx, connect.NewRequest(&appv1.ListKbMemorySyncMachinesRequest{}))
	if err != nil || len(empty.Msg.GetMachines()) != 0 {
		t.Fatalf("no machine yet: %v %v", empty, err)
	}
	// The machines report through package kb, as the MCP tool does.
	svc, err := kb.New(ke.store.Pool(), tenantID, ke.statePath)
	if err != nil {
		t.Fatal(err)
	}
	me := kb.Viewer{UserID: owner.userID}
	if _, err := svc.ReportMemorySync(ctx, me, kb.MemorySyncReport{Machine: "mac-mini", Tools: []string{"claude", "codex"}, Stage: kb.SyncHarvest, Count: 4}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ReportMemorySync(ctx, me, kb.MemorySyncReport{Machine: "mac-mini", Stage: kb.SyncRender, Error: "render_failed"}); err != nil {
		t.Fatal(err)
	}
	if got, err := svc.ReportMemorySync(ctx, me, kb.MemorySyncReport{Machine: "pc", Tools: []string{"claude"}, Stage: kb.SyncSeen, WantLease: true}); err != nil || !got.Lease {
		t.Fatalf("lease %+v %v", got, err)
	}
	resp, err := owner.kb.ListKbMemorySyncMachines(ctx, connect.NewRequest(&appv1.ListKbMemorySyncMachinesRequest{}))
	if err != nil {
		t.Fatal(err)
	}
	ms := resp.Msg.GetMachines()
	if len(ms) != 2 || ms[0].GetMachine() != "pc" || !ms[0].GetLease() || ms[0].GetHarvestedAt() != 0 || ms[0].GetSeenAt() == 0 {
		t.Fatalf("machines %v", ms)
	}
	if m := ms[1]; m.GetMachine() != "mac-mini" || m.GetLease() || m.GetHarvested() != 4 || m.GetHarvestedAt() == 0 || m.GetRenderedAt() == 0 ||
		m.GetError() != "render_failed" || len(m.GetTools()) != 2 {
		t.Fatalf("mac-mini %v", m)
	}
	if theirs, err := other.kb.ListKbMemorySyncMachines(ctx, connect.NewRequest(&appv1.ListKbMemorySyncMachinesRequest{})); err != nil || len(theirs.Msg.GetMachines()) != 0 {
		t.Fatalf("another user's machines: %v %v", theirs, err)
	}
}
