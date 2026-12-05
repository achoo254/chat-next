package api_test

import (
	"context"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/gen/app/v1/appv1connect"
	"app.local/server/internal/api"
	"app.local/server/internal/config"
	"app.local/server/internal/store"
	"connectrpc.com/connect"
)

func (e *env) intelClient(t *testing.T, username string) (appv1connect.IntelServiceClient, int64) {
	t.Helper()
	m := e.member(t, username)
	return appv1connect.NewIntelServiceClient(m.http, e.srv.URL+"/rpc", withOrigin(e.srv.URL)), m.userID
}

// intelDisabledEverywhere checks that every call but the status answers
// intel_disabled and the status says off.
func intelDisabledEverywhere(t *testing.T, c appv1connect.IntelServiceClient, what string) {
	t.Helper()
	ctx := t.Context()
	status, err := c.GetIntelStatus(ctx, connect.NewRequest(&appv1.GetIntelStatusRequest{}))
	if err != nil || status.Msg.GetEnabled() {
		t.Fatalf("%s: status %v %v", what, status, err)
	}
	_, err = c.ListIntelItems(ctx, connect.NewRequest(&appv1.ListIntelItemsRequest{}))
	kbFails(t, err, connect.CodeFailedPrecondition, "intel_disabled", what+": list")
	_, err = c.MarkIntelItemRead(ctx, connect.NewRequest(&appv1.MarkIntelItemReadRequest{Id: 1}))
	kbFails(t, err, connect.CodeFailedPrecondition, "intel_disabled", what+": mark")
	_, err = c.MarkAllIntelItemsRead(ctx, connect.NewRequest(&appv1.MarkAllIntelItemsReadRequest{}))
	kbFails(t, err, connect.CodeFailedPrecondition, "intel_disabled", what+": mark all")
	_, err = c.DeleteIntelItem(ctx, connect.NewRequest(&appv1.DeleteIntelItemRequest{Id: 1}))
	kbFails(t, err, connect.CodeFailedPrecondition, "intel_disabled", what+": delete")
	_, err = c.CountUnreadHotIntel(ctx, connect.NewRequest(&appv1.CountUnreadHotIntelRequest{}))
	kbFails(t, err, connect.CodeFailedPrecondition, "intel_disabled", what+": count")
}

func TestIntelDisabled(t *testing.T) {
	e := newEnv(t)
	c, _ := e.intelClient(t, "inteloff")
	intelDisabledEverywhere(t, c, "feature off")
}

func TestIntelRPC(t *testing.T) {
	var owner, other int64
	e := newEnvWith(t, func(st *store.Store) {
		for _, u := range []struct {
			name string
			id   *int64
		}{{"intelowner", &owner}, {"intelother", &other}} {
			row, err := st.UpsertIdPUser(context.Background(), tenantID, store.IdPProfile{Sub: "acc_" + u.name, PreferredUsername: u.name, Name: u.name})
			if err != nil {
				t.Fatal(err)
			}
			*u.id = row.ID
		}
	}, func(c *config.Config, _ *api.Options) {
		c.IntelEnabled = true
		c.IntelOwnerIDs = []int64{owner, other}
	})
	ctx := t.Context()
	own, ownID := e.intelClient(t, "intelowner")
	theirs, _ := e.intelClient(t, "intelother")
	guest, _ := e.intelClient(t, "intelguest")
	intelDisabledEverywhere(t, guest, "not an owner")
	if ownID != owner {
		t.Fatalf("owner id %d, want %d", ownID, owner)
	}

	// Items as the machine would leave them (texts sealed under another
	// key: the list shows them unreadable instead of failing).
	insert := func(key, band, category, trust string, seen time.Duration) int64 {
		t.Helper()
		at := time.Now().Add(-seen)
		var id int64
		if err := e.store.Pool().QueryRow(ctx, `
			INSERT INTO intel.items (owner_id, item_key, category, band, trust, score, text_sealed, cves, first_seen_at, last_seen_at)
			VALUES ($1, $2, $3, $4, $5, 95, '\x01', '{CVE-2026-0001}', $6, $6) RETURNING id`,
			owner, key, category, band, trust, at).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	hot := insert("rpc-hot-0001", "hot", "own", "sourced", time.Hour)
	digest := insert("rpc-dig-0001", "digest", "trend", "sourced", 2*time.Hour)
	insert("rpc-dig-0002", "digest", "own", "unverified", 3*time.Hour)

	list := func(req *appv1.ListIntelItemsRequest) []*appv1.IntelItem {
		t.Helper()
		resp, err := own.ListIntelItems(ctx, connect.NewRequest(req))
		if err != nil {
			t.Fatal(err)
		}
		return resp.Msg.GetItems()
	}
	all := list(&appv1.ListIntelItemsRequest{})
	if len(all) != 3 || all[0].GetId() != hot || all[0].GetBand() != appv1.IntelBand_INTEL_BAND_HOT || all[0].GetScore() != 95 ||
		!all[0].GetUnreadable() || all[0].GetText() != "" || all[0].GetCves()[0] != "CVE-2026-0001" || all[0].GetReadAt() != 0 {
		t.Fatalf("list %v", all)
	}
	if n := len(list(&appv1.ListIntelItemsRequest{Band: appv1.IntelBand_INTEL_BAND_DIGEST})); n != 2 {
		t.Fatalf("digest %d", n)
	}
	if n := len(list(&appv1.ListIntelItemsRequest{Category: appv1.IntelCategory_INTEL_CATEGORY_TREND})); n != 1 {
		t.Fatalf("trend %d", n)
	}
	_, err := own.ListIntelItems(ctx, connect.NewRequest(&appv1.ListIntelItemsRequest{Band: appv1.IntelBand(9)}))
	kbFails(t, err, connect.CodeInvalidArgument, "intel_invalid", "an unknown band")

	count := func() int32 {
		t.Helper()
		resp, err := own.CountUnreadHotIntel(ctx, connect.NewRequest(&appv1.CountUnreadHotIntelRequest{}))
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
		_, err := theirs.MarkIntelItemRead(ctx, connect.NewRequest(&appv1.MarkIntelItemReadRequest{Id: id}))
		kbFails(t, err, connect.CodeNotFound, "intel_not_found", "mark another's item")
		_, err = theirs.DeleteIntelItem(ctx, connect.NewRequest(&appv1.DeleteIntelItemRequest{Id: id}))
		kbFails(t, err, connect.CodeNotFound, "intel_not_found", "delete another's item")
	}
	if resp, err := theirs.ListIntelItems(ctx, connect.NewRequest(&appv1.ListIntelItemsRequest{})); err != nil || len(resp.Msg.GetItems()) != 0 {
		t.Fatalf("another lists %v %v", resp, err)
	}

	// The banner marks the hot ones read, then one, then all.
	marked, err := own.MarkAllIntelItemsRead(ctx, connect.NewRequest(&appv1.MarkAllIntelItemsReadRequest{Band: appv1.IntelBand_INTEL_BAND_HOT}))
	if err != nil || marked.Msg.GetMarked() != 1 || count() != 0 {
		t.Fatalf("mark hot %v %v", marked, err)
	}
	if _, err := own.MarkIntelItemRead(ctx, connect.NewRequest(&appv1.MarkIntelItemReadRequest{Id: digest})); err != nil {
		t.Fatal(err)
	}
	if n := len(list(&appv1.ListIntelItemsRequest{UnreadOnly: true})); n != 1 {
		t.Fatalf("unread %d", n)
	}
	marked, err = own.MarkAllIntelItemsRead(ctx, connect.NewRequest(&appv1.MarkAllIntelItemsReadRequest{}))
	if err != nil || marked.Msg.GetMarked() != 1 {
		t.Fatalf("mark all %v %v", marked, err)
	}
	if _, err := own.DeleteIntelItem(ctx, connect.NewRequest(&appv1.DeleteIntelItemRequest{Id: digest})); err != nil {
		t.Fatal(err)
	}
	_, err = own.DeleteIntelItem(ctx, connect.NewRequest(&appv1.DeleteIntelItemRequest{Id: digest}))
	kbFails(t, err, connect.CodeNotFound, "intel_not_found", "delete again")
	if n := len(list(&appv1.ListIntelItemsRequest{})); n != 2 {
		t.Fatalf("after delete %d", n)
	}
}
