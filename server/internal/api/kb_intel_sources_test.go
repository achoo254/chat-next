package api_test

import (
	"bytes"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"connectrpc.com/connect"
)

// The intelligence sources over KbService: one list per account, a chat the
// user is not in or hides from AI refused, and only a machine of the user
// chosen as the reader.
func TestKBIntelSources(t *testing.T) {
	ke := newKBEnv(t, kbToChat...)
	ctx := t.Context()
	owner := ke.kbUser(t, "kbsrcowner")
	other := ke.kbUser(t, "kbsrcother")
	pool := ke.store.Pool()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	join := func(chatID, user int64, hidden bool) {
		exec(`INSERT INTO chats (id, tenant_id, type, creator_id) VALUES ($1, $2, 'group', $3) ON CONFLICT DO NOTHING`, chatID, tenantID, user)
		exec(`INSERT INTO chat_members (chat_id, user_id, hidden_from_ai) VALUES ($1, $2, $3)`, chatID, user, hidden)
	}
	machine := func(user int64, n byte) int64 {
		var id int64
		if err := pool.QueryRow(ctx, `INSERT INTO machines (tenant_id, user_id, name, os, arch, agent_version, public_key, secret_hash)
			VALUES ($1, $2, 'pc', 'linux', 'x64', '3.90.0', $3, $4) RETURNING id`,
			tenantID, user, bytes.Repeat([]byte{n}, 32), bytes.Repeat([]byte{n + 100}, 32)).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	join(880001, owner.userID, false)
	join(880002, owner.userID, true)
	join(880003, other.userID, false)
	mine, theirs := machine(owner.userID, 41), machine(other.userID, 42)

	set, err := owner.kb.SetKbIntelSource(ctx, connect.NewRequest(&appv1.SetKbIntelSourceRequest{ChatId: 880001, Title: "Tin", App: "telegram", On: true, OpId: "src-1"}))
	if err != nil {
		t.Fatal(err)
	}
	l := set.Msg.GetList()
	if len(l.GetSources()) != 1 || l.GetSources()[0].GetTitle() != "Tin" || l.GetSources()[0].GetStarted() || l.GetReader() != nil || l.GetMaxSources() != 50 ||
		l.GetSources()[0].GetState() != appv1.KbIntelSourceState_KB_INTEL_SOURCE_STATE_OK {
		t.Fatalf("list %v", l)
	}
	_, err = owner.kb.SetKbIntelSource(ctx, connect.NewRequest(&appv1.SetKbIntelSourceRequest{ChatId: 880002, Title: "Ẩn", On: true}))
	kbFails(t, err, connect.CodeInvalidArgument, "kb_invalid", "a chat hidden from AI")
	_, err = owner.kb.SetKbIntelSource(ctx, connect.NewRequest(&appv1.SetKbIntelSourceRequest{ChatId: 880003, Title: "x", On: true}))
	kbFails(t, err, connect.CodeNotFound, "kb_not_found", "a chat of someone else")

	// Someone else sees none of it.
	got, err := other.kb.ListKbIntelSources(ctx, connect.NewRequest(&appv1.ListKbIntelSourcesRequest{}))
	if err != nil || len(got.Msg.GetList().GetSources()) != 0 {
		t.Fatalf("other %v %v", got, err)
	}

	_, err = owner.kb.SetKbIntelReader(ctx, connect.NewRequest(&appv1.SetKbIntelReaderRequest{MachineId: theirs}))
	kbFails(t, err, connect.CodeNotFound, "kb_not_found", "a machine of someone else")
	r, err := owner.kb.SetKbIntelReader(ctx, connect.NewRequest(&appv1.SetKbIntelReaderRequest{MachineId: mine, OpId: "reader-1"}))
	if err != nil || r.Msg.GetList().GetReader().GetMachineId() != mine || r.Msg.GetList().GetReader().GetName() != "pc" {
		t.Fatalf("reader %v %v", r, err)
	}
	r, err = owner.kb.SetKbIntelReader(ctx, connect.NewRequest(&appv1.SetKbIntelReaderRequest{}))
	if err != nil || r.Msg.GetList().GetReader() != nil {
		t.Fatalf("no reader %v %v", r, err)
	}
	set, err = owner.kb.SetKbIntelSource(ctx, connect.NewRequest(&appv1.SetKbIntelSourceRequest{ChatId: 880001, On: false}))
	if err != nil || len(set.Msg.GetList().GetSources()) != 0 {
		t.Fatalf("off %v %v", set, err)
	}
}

func TestKBIntelSourcesDisabled(t *testing.T) {
	e := newEnv(t)
	u := e.kbUser(t, "kbsrcoff")
	_, err := u.kb.ListKbIntelSources(t.Context(), connect.NewRequest(&appv1.ListKbIntelSourcesRequest{}))
	kbFails(t, err, connect.CodeFailedPrecondition, "kb_disabled", "list")
}
