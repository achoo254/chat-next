package api_test

import (
	"bytes"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/kb"
	"connectrpc.com/connect"
)

// The Architecture menu over KbService: the owner's own sources, decisions,
// reader, keywords and news only.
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

	// News handed over by the reader, as the MCP tool does, with a key of the
	// test's own: the server shows their texts as unreadable.
	svc, err := kb.New(pool, tenantID, ke.statePath)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.EnableArch(kb.ArchConfig{SessionKey: []byte("another session key of 32 bytes!")}); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	var items []kb.ArchItemInput
	for _, k := range []string{"rpc-arch-0001", "rpc-arch-0002"} {
		items = append(items, kb.ArchItemInput{Key: k, Kind: kb.ArchItemRelease, Title: "t", Summary: "s", PrimaryURL: "https://example.test/" + k,
			SourceID: id, Score: 70, SeenAt: now})
	}
	if _, err := svc.AddArchItems(ctx, kb.Viewer{UserID: owner.userID}, mine, items, ""); err != nil {
		t.Fatal(err)
	}
	list, err := owner.kb.ListArchItems(ctx, connect.NewRequest(&appv1.ListArchItemsRequest{Kind: appv1.KbArchItemKind_KB_ARCH_ITEM_KIND_RELEASE}))
	if err != nil || len(list.Msg.GetItems()) != 2 || !list.Msg.GetItems()[0].GetUnreadable() || list.Msg.GetItems()[0].GetPrimaryHost() != "example.test" ||
		list.Msg.GetItems()[0].GetSourceCount() != 1 {
		t.Fatalf("items %v %v", list, err)
	}
	if l, _ := owner.kb.ListArchItems(ctx, connect.NewRequest(&appv1.ListArchItemsRequest{Kind: appv1.KbArchItemKind_KB_ARCH_ITEM_KIND_PATTERN})); len(l.Msg.GetItems()) != 0 {
		t.Fatalf("patterns %v", l)
	}
	if l, _ := other.kb.ListArchItems(ctx, connect.NewRequest(&appv1.ListArchItemsRequest{})); len(l.Msg.GetItems()) != 0 {
		t.Fatalf("other items %v", l)
	}
	c, err := owner.kb.CountArchUnread(ctx, connect.NewRequest(&appv1.CountArchUnreadRequest{}))
	if err != nil || c.Msg.GetCount() != 2 {
		t.Fatalf("count %v %v", c, err)
	}
	m, err := owner.kb.MarkArchItemsRead(ctx, connect.NewRequest(&appv1.MarkArchItemsReadRequest{Ids: []int64{list.Msg.GetItems()[0].GetId()}}))
	if err != nil || m.Msg.GetMarked() != 1 {
		t.Fatalf("mark %v %v", m, err)
	}
	m, err = owner.kb.MarkArchItemsRead(ctx, connect.NewRequest(&appv1.MarkArchItemsReadRequest{All: true, OpId: "arch-read-all"}))
	if err != nil || m.Msg.GetMarked() != 1 {
		t.Fatalf("mark all %v %v", m, err)
	}
	if c, _ = owner.kb.CountArchUnread(ctx, connect.NewRequest(&appv1.CountArchUnreadRequest{})); c.Msg.GetCount() != 0 {
		t.Fatalf("count after %v", c)
	}

	// The weekly digest and pattern notes the reader wrote, as the MCP tool keeps them.
	if n, err := owner.kb.GetArchNotes(ctx, connect.NewRequest(&appv1.GetArchNotesRequest{})); err != nil || n.Msg.GetDigest() != nil || len(n.Msg.GetNotes()) != 0 {
		t.Fatalf("no notes yet %v %v", n, err)
	}
	if _, err := svc.SaveArchNotes(ctx, kb.Viewer{UserID: owner.userID}, mine, kb.ArchNotesInput{Week: "2026-W49",
		Digest: kb.ArchNoteText{Title: "Tóm tắt tuần", Markdown: "> Viết tự động từ nguồn ngoài, chưa kiểm chứng.\n\n## Điểm chính\n\nHàng đợi."},
		Notes:  []kb.ArchPatternNote{{Key: "outbox", ArchNoteText: kb.ArchNoteText{Title: "Outbox", Markdown: "## Vấn đề\n\nGửi sự kiện."}}}}, ""); err != nil {
		t.Fatal(err)
	}
	n, err := owner.kb.GetArchNotes(ctx, connect.NewRequest(&appv1.GetArchNotesRequest{}))
	if err != nil || n.Msg.GetDigest().GetWeek() != "2026-W49" || n.Msg.GetDigest().GetExcerpt() != "Điểm chính Hàng đợi." || n.Msg.GetDigest().GetUpdatedAt() == 0 ||
		len(n.Msg.GetNotes()) != 1 || n.Msg.GetNotes()[0].GetTitle() != "Outbox" || n.Msg.GetNotes()[0].GetDocumentId() == "" {
		t.Fatalf("notes %v %v", n, err)
	}
	if o, err := other.kb.GetArchNotes(ctx, connect.NewRequest(&appv1.GetArchNotesRequest{})); err != nil || o.Msg.GetDigest() != nil || len(o.Msg.GetNotes()) != 0 {
		t.Fatalf("other notes %v %v", o, err)
	}
}

func TestKBArchDisabled(t *testing.T) {
	e := newEnv(t)
	u := e.kbUser(t, "kbarchoff")
	_, err := u.kb.GetArchSources(t.Context(), connect.NewRequest(&appv1.GetArchSourcesRequest{}))
	kbFails(t, err, connect.CodeFailedPrecondition, "kb_disabled", "sources")
	_, err = u.kb.CountArchUnread(t.Context(), connect.NewRequest(&appv1.CountArchUnreadRequest{}))
	kbFails(t, err, connect.CodeFailedPrecondition, "kb_disabled", "count")
	_, err = u.kb.GetArchNotes(t.Context(), connect.NewRequest(&appv1.GetArchNotesRequest{}))
	kbFails(t, err, connect.CodeFailedPrecondition, "kb_disabled", "notes")
}
