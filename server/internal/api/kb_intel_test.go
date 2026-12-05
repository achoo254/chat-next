package api_test

import (
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/kb"
	"connectrpc.com/connect"
)

// The security news over KbService: the owner's own items only, filters,
// read marks and deletion. The items are handed over through package kb, as
// the MCP tool does, with a key of the test's own: the server shows their
// texts as unreadable instead of failing.
func TestKBIntel(t *testing.T) {
	ke := newKBEnv(t, kbToChat...)
	ctx := t.Context()
	owner := ke.kbUser(t, "kbintelowner")
	other := ke.kbUser(t, "kbintelother")

	svc, err := kb.New(ke.store.Pool(), tenantID, ke.statePath)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.EnableIntel(kb.IntelConfig{SessionKey: []byte("another session key of 32 bytes!")}); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	item := func(key, category, trust string, score float64, seen time.Duration) kb.IntelInput {
		return kb.IntelInput{Key: key, Category: category, Trust: trust, Score: score, Text: "tin", CVEs: []string{"CVE-2026-0001"},
			FirstSeenAt: now.Add(-seen - time.Hour), LastSeenAt: now.Add(-seen)}
	}
	if _, err := svc.AddIntel(ctx, kb.Viewer{UserID: owner.userID}, []kb.IntelInput{
		item("rpc-hot-0001", kb.IntelOwn, kb.IntelSourced, 0.95, time.Hour),
		item("rpc-dig-0001", kb.IntelTrend, kb.IntelSourced, 0.7, 2*time.Hour),
		item("rpc-dig-0002", kb.IntelOwn, kb.IntelUnverified, 0.95, 3*time.Hour),
	}, ""); err != nil {
		t.Fatal(err)
	}

	list := func(req *appv1.ListKbIntelRequest) []*appv1.KbIntelItem {
		t.Helper()
		resp, err := owner.kb.ListKbIntel(ctx, connect.NewRequest(req))
		if err != nil {
			t.Fatal(err)
		}
		return resp.Msg.GetItems()
	}
	all := list(&appv1.ListKbIntelRequest{})
	if len(all) != 3 || all[0].GetBand() != appv1.KbIntelBand_KB_INTEL_BAND_HOT || all[0].GetScore() != 95 || !all[0].GetUnreadable() ||
		all[0].GetText() != "" || all[0].GetCves()[0] != "CVE-2026-0001" || all[0].GetReadAt() != 0 {
		t.Fatalf("list %v", all)
	}
	hot, digest := all[0].GetId(), all[1].GetId()
	if n := len(list(&appv1.ListKbIntelRequest{Band: appv1.KbIntelBand_KB_INTEL_BAND_DIGEST})); n != 2 {
		t.Fatalf("digest %d", n)
	}
	if n := len(list(&appv1.ListKbIntelRequest{Category: appv1.KbIntelCategory_KB_INTEL_CATEGORY_TREND})); n != 1 {
		t.Fatalf("trend %d", n)
	}
	_, err = owner.kb.ListKbIntel(ctx, connect.NewRequest(&appv1.ListKbIntelRequest{Band: appv1.KbIntelBand(9)}))
	kbFails(t, err, connect.CodeInvalidArgument, "kb_invalid", "an unknown band")

	count := func() int32 {
		t.Helper()
		resp, err := owner.kb.CountKbIntelHot(ctx, connect.NewRequest(&appv1.CountKbIntelHotRequest{}))
		if err != nil {
			t.Fatal(err)
		}
		return resp.Msg.GetCount()
	}
	if count() != 1 {
		t.Fatal("unread hot count")
	}

	// Someone else's item is not found, exactly like one that does not exist.
	for _, id := range []int64{hot, hot + 1000} {
		_, err := other.kb.MarkKbIntelRead(ctx, connect.NewRequest(&appv1.MarkKbIntelReadRequest{Id: id}))
		kbFails(t, err, connect.CodeNotFound, "kb_not_found", "mark another's item")
		_, err = other.kb.DeleteKbIntel(ctx, connect.NewRequest(&appv1.DeleteKbIntelRequest{Id: id}))
		kbFails(t, err, connect.CodeNotFound, "kb_not_found", "delete another's item")
	}
	if resp, err := other.kb.ListKbIntel(ctx, connect.NewRequest(&appv1.ListKbIntelRequest{})); err != nil || len(resp.Msg.GetItems()) != 0 {
		t.Fatalf("another lists %v %v", resp, err)
	}

	// The banner marks the hot ones read, then one, then all.
	marked, err := owner.kb.MarkAllKbIntelRead(ctx, connect.NewRequest(&appv1.MarkAllKbIntelReadRequest{Band: appv1.KbIntelBand_KB_INTEL_BAND_HOT}))
	if err != nil || marked.Msg.GetMarked() != 1 || count() != 0 {
		t.Fatalf("mark hot %v %v", marked, err)
	}
	if _, err := owner.kb.MarkKbIntelRead(ctx, connect.NewRequest(&appv1.MarkKbIntelReadRequest{Id: digest})); err != nil {
		t.Fatal(err)
	}
	if n := len(list(&appv1.ListKbIntelRequest{UnreadOnly: true})); n != 1 {
		t.Fatalf("unread %d", n)
	}
	marked, err = owner.kb.MarkAllKbIntelRead(ctx, connect.NewRequest(&appv1.MarkAllKbIntelReadRequest{}))
	if err != nil || marked.Msg.GetMarked() != 1 {
		t.Fatalf("mark all %v %v", marked, err)
	}
	if _, err := owner.kb.DeleteKbIntel(ctx, connect.NewRequest(&appv1.DeleteKbIntelRequest{Id: digest, OpId: "web:del-1"})); err != nil {
		t.Fatal(err)
	}
	// Repeated with its op_id: the first answer.
	if _, err := owner.kb.DeleteKbIntel(ctx, connect.NewRequest(&appv1.DeleteKbIntelRequest{Id: digest, OpId: "web:del-1"})); err != nil {
		t.Fatalf("delete replayed: %v", err)
	}
	_, err = owner.kb.DeleteKbIntel(ctx, connect.NewRequest(&appv1.DeleteKbIntelRequest{Id: digest}))
	kbFails(t, err, connect.CodeNotFound, "kb_not_found", "delete again")
	if n := len(list(&appv1.ListKbIntelRequest{})); n != 2 {
		t.Fatalf("after delete %d", n)
	}
}

// Without the knowledge base every security news call is kb_disabled.
func TestKBIntelDisabled(t *testing.T) {
	e := newEnv(t)
	u := e.kbUser(t, "kbinteloff")
	_, err := u.kb.ListKbIntel(t.Context(), connect.NewRequest(&appv1.ListKbIntelRequest{}))
	kbFails(t, err, connect.CodeFailedPrecondition, "kb_disabled", "list")
	_, err = u.kb.CountKbIntelHot(t.Context(), connect.NewRequest(&appv1.CountKbIntelHotRequest{}))
	kbFails(t, err, connect.CodeFailedPrecondition, "kb_disabled", "count")
}
