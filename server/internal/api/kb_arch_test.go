package api_test

import (
	"bytes"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"connectrpc.com/connect"
)

// The Architecture menu over KbService: the owner's own sources, decisions,
// reader and keywords only.
func TestKBArch(t *testing.T) {
	ke := newKBEnv(t, kbToChat...)
	ctx := t.Context()
	owner := ke.kbUser(t, "kbarchowner")
	other := ke.kbUser(t, "kbarchother")
	pool := ke.store.Pool()
	machine := func(user int64, n byte) int64 {
		var id int64
		if err := pool.QueryRow(ctx, `INSERT INTO machines (tenant_id, user_id, name, os, arch, agent_version, public_key, secret_hash)
			VALUES ($1, $2, 'pc', 'linux', 'x64', '3.90.0', $3, $4) RETURNING id`,
			tenantID, user, bytes.Repeat([]byte{n}, 32), bytes.Repeat([]byte{n + 100}, 32)).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	mine, theirs := machine(owner.userID, 51), machine(other.userID, 52)

	if _, err := owner.kb.SetKbIntelReader(ctx, connect.NewRequest(&appv1.SetKbIntelReaderRequest{MachineId: mine})); err != nil {
		t.Fatal(err)
	}
	got, err := owner.kb.GetArchSources(ctx, connect.NewRequest(&appv1.GetArchSourcesRequest{}))
	if err != nil || got.Msg.GetList().GetReader() != nil || got.Msg.GetList().GetIntelReader().GetMachineId() != mine ||
		got.Msg.GetList().GetMaxKeywords() != 30 {
		t.Fatalf("empty %v %v", got, err)
	}
	_, err = owner.kb.SetArchReader(ctx, connect.NewRequest(&appv1.SetArchReaderRequest{MachineId: theirs}))
	kbFails(t, err, connect.CodeNotFound, "kb_not_found", "a machine of someone else")
	r, err := owner.kb.SetArchReader(ctx, connect.NewRequest(&appv1.SetArchReaderRequest{MachineId: mine, OpId: "arch-reader-1"}))
	if err != nil || r.Msg.GetList().GetReader().GetMachineId() != mine {
		t.Fatalf("reader %v %v", r, err)
	}
	kw, err := owner.kb.SetArchKeywords(ctx, connect.NewRequest(&appv1.SetArchKeywordsRequest{Keywords: []string{"rate limit", "design system"}}))
	if err != nil || len(kw.Msg.GetList().GetKeywords()) != 2 {
		t.Fatalf("keywords %v %v", kw, err)
	}

	add, err := owner.kb.AddArchSource(ctx, connect.NewRequest(&appv1.AddArchSourceRequest{
		Kind: appv1.KbArchSourceKind_KB_ARCH_SOURCE_KIND_TELEGRAM, Ref: "@Arch_Channel", Title: "Kênh", OpId: "arch-add-1"}))
	if err != nil {
		t.Fatal(err)
	}
	srcs := add.Msg.GetList().GetSources()
	if len(srcs) != 1 || srcs[0].GetRef() != "arch_channel" || srcs[0].GetState() != appv1.KbArchSourceState_KB_ARCH_SOURCE_STATE_TRIAL ||
		srcs[0].GetDecidedBy() != appv1.KbArchDecider_KB_ARCH_DECIDER_OWNER || !srcs[0].GetAddedByOwner() ||
		srcs[0].GetReadState() != appv1.KbArchReadState_KB_ARCH_READ_STATE_WAITING_JOIN || srcs[0].GetJoinRequestedAt() == 0 {
		t.Fatalf("added %v", srcs)
	}
	id := srcs[0].GetId()
	_, err = owner.kb.AddArchSource(ctx, connect.NewRequest(&appv1.AddArchSourceRequest{Kind: appv1.KbArchSourceKind_KB_ARCH_SOURCE_KIND_TELEGRAM, Ref: "a b"}))
	kbFails(t, err, connect.CodeInvalidArgument, "kb_invalid", "a bad reference")
	_, err = owner.kb.OverrideArchSource(ctx, connect.NewRequest(&appv1.OverrideArchSourceRequest{Id: id}))
	kbFails(t, err, connect.CodeInvalidArgument, "kb_invalid", "no decision")
	_, err = other.kb.OverrideArchSource(ctx, connect.NewRequest(&appv1.OverrideArchSourceRequest{Id: id, Decision: appv1.KbArchDecision_KB_ARCH_DECISION_DROP}))
	kbFails(t, err, connect.CodeNotFound, "kb_not_found", "a source of someone else")
	ov, err := owner.kb.OverrideArchSource(ctx, connect.NewRequest(&appv1.OverrideArchSourceRequest{Id: id, Decision: appv1.KbArchDecision_KB_ARCH_DECISION_DROP}))
	if err != nil || ov.Msg.GetList().GetSources()[0].GetState() != appv1.KbArchSourceState_KB_ARCH_SOURCE_STATE_DROPPED {
		t.Fatalf("drop %v %v", ov, err)
	}
	if o, err := other.kb.GetArchSources(ctx, connect.NewRequest(&appv1.GetArchSourcesRequest{})); err != nil || len(o.Msg.GetList().GetSources()) != 0 {
		t.Fatalf("other %v %v", o, err)
	}
}

func TestKBArchDisabled(t *testing.T) {
	e := newEnv(t)
	u := e.kbUser(t, "kbarchoff")
	_, err := u.kb.GetArchSources(t.Context(), connect.NewRequest(&appv1.GetArchSourcesRequest{}))
	kbFails(t, err, connect.CodeFailedPrecondition, "kb_disabled", "sources")
}
