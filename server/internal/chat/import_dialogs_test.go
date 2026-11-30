package chat

import (
	"context"
	"slices"
	"testing"
	"time"

	"app.local/server/internal/bridge/feature"
)

func (h *harness) ownerDialog(chatID, owner int64) (mute int64, pinned, unread bool) {
	h.t.Helper()
	if err := h.st.Pool().QueryRow(context.Background(), `
		SELECT coalesce(mute_until, 0), pin_rank IS NOT NULL, unread_mark FROM chat_members WHERE chat_id = $1 AND user_id = $2`,
		chatID, owner).Scan(&mute, &pinned, &unread); err != nil {
		h.t.Fatal(err)
	}
	return
}

func (h *harness) queuedOps(chatID int64) []string {
	h.t.Helper()
	rows, err := h.st.Pool().Query(context.Background(), `SELECT op || ':' || feature || ':' || status FROM external_outbox WHERE chat_id = $1 AND seq = 0 ORDER BY id`, chatID)
	if err != nil {
		h.t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			h.t.Fatal(err)
		}
		out = append(out, s)
	}
	return out
}

func TestTheOtherAppsStateOfAChatSetsTheOwnersMuteUnreadMarkAndPinWithoutQueueingAnything(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	owner := h.user("owner")
	chatID := h.group(owner)
	h.linkChat(owner, chatID, DirectionBoth)
	until := time.Now().Add(time.Hour).Unix()
	var changed [3]bool
	if err := h.importInto(chatID, owner, func(it *ImportTx) error {
		var err error
		if changed[0], err = it.SetOwnerMute(ctx, until); err != nil {
			return err
		}
		if changed[1], err = it.SetOwnerUnreadMark(ctx, true); err != nil {
			return err
		}
		changed[2], err = it.SetOwnerDialogPinned(ctx, true)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if changed != [3]bool{true, true, true} {
		t.Fatalf("changed = %v, want all three", changed)
	}
	if m, p, u := h.ownerDialog(chatID, owner); m != until || !p || !u {
		t.Fatalf("owner state = %d %v %v", m, p, u)
	}
	if rows := h.queuedOps(chatID); len(rows) != 0 {
		t.Fatalf("a change that came from the other app was queued to go back: %v", rows)
	}
	// the same state again changes nothing, and a mute that ended counts as not muted
	if err := h.importInto(chatID, owner, func(it *ImportTx) error {
		a, _ := it.SetOwnerMute(ctx, until)
		b, _ := it.SetOwnerUnreadMark(ctx, true)
		c, _ := it.SetOwnerDialogPinned(ctx, true)
		if a || b || c {
			t.Errorf("repeating a state reported changes: %v %v %v", a, b, c)
		}
		d, err := it.SetOwnerMute(ctx, 0)
		if err != nil || !d {
			t.Errorf("unmuting = %v, %v", d, err)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestPinningMoreChatsThanChatAllowsIsRefusedAndTheOthersStay(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	owner := h.user("owner")
	var chats []int64
	for i := 0; i < pinnedDialogsMax+1; i++ {
		c := h.group(owner)
		h.linkChat(owner, c, DirectionIn)
		chats = append(chats, c)
	}
	for i, c := range chats {
		err := h.importInto(c, owner, func(it *ImportTx) error { _, err := it.SetOwnerDialogPinned(ctx, true); return err })
		if (i < pinnedDialogsMax) != (err == nil) {
			t.Fatalf("pin %d: err = %v", i, err)
		}
	}
}

func TestMuteUnreadMarkAndPinSetInChatAreQueuedForTheAppAsTheStateWantedUnderTheirFeature(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	owner := h.user("owner")
	chatID := h.group(owner)
	h.linkChat(owner, chatID, DirectionBoth)
	if _, err := h.svc.SetDialogMute(ctx, owner, chatID, 3600, false); err != nil {
		t.Fatal(err)
	}
	for _, on := range []bool{true, false, true} {
		if _, err := h.svc.SetDialogPinned(ctx, owner, chatID, on); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := h.svc.SetDialogUnreadMark(ctx, owner, chatID, true); err != nil {
		t.Fatal(err)
	}
	want := []string{"set_mute:notify:pending", "set_dialog_pin:dialog:pending", "set_unread_mark:dialog:pending"}
	if got := h.queuedOps(chatID); !equalStrings(got, want) {
		t.Fatalf("queued = %v, want %v (one row per kind: the last state replaces the earlier)", got, want)
	}
	// switched off, nothing more is queued
	if err := h.svc.SetImportedFeature(ctx, owner, chatID, feature.Dialog, feature.In); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.SetDialogPinned(ctx, owner, chatID, false); err != nil {
		t.Fatal(err)
	}
	if got := h.queuedOps(chatID); !equalStrings(got, []string{"set_mute:notify:pending", "set_dialog_pin:dialog:cancelled", "set_unread_mark:dialog:cancelled"}) {
		t.Fatalf("queued = %v, want the dialog rows cancelled and no new one", got)
	}
}

func TestTheStorageChatOfAnotherAppIsPinnedOnceAboveTheOtherPins(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	owner := h.user("owner")
	cloud := h.group(owner)
	h.linkChatTo("zalo", owner, cloud, DirectionBoth)
	pin := func(chatID int64, pinned bool) {
		t.Helper()
		if _, err := h.svc.SetDialogPinned(ctx, owner, chatID, pinned); err != nil {
			t.Fatal(err)
		}
	}
	var others []int64 // top first
	for range pinnedDialogsMax {
		c := h.group(owner)
		pin(c, true)
		others = append([]int64{c}, others...)
	}
	mark := func() {
		t.Helper()
		if err := h.importInto(cloud, owner, func(it *ImportTx) error { return it.PinOwnerCloud(ctx) }); err != nil {
			t.Fatal(err)
		}
	}
	pins := func() []int64 {
		t.Helper()
		page, err := h.svc.GetDialogs(ctx, owner, "", 0)
		if err != nil {
			t.Fatal(err)
		}
		return page.GetPinnedChatIds()
	}
	// The limit of pinned chats does not keep it out.
	mark()
	if got := pins(); !slices.Equal(got, append([]int64{cloud}, others...)) {
		t.Fatalf("pinned = %v, want %d first, then %v", got, cloud, others)
	}
	if rows := h.queuedOps(cloud); len(rows) != 0 {
		t.Fatalf("the pin was queued for the other app: %v", rows)
	}
	// A chat pinned later comes under it (two unpinned first: the storage chat counts as a pin).
	last, second := others[len(others)-1], others[len(others)-2]
	pin(last, false)
	pin(second, false)
	pin(last, true)
	if got := pins(); len(got) != pinnedDialogsMax || got[0] != cloud || got[1] != last {
		t.Fatalf("after a later pin = %v, want %d, then %d", got, cloud, last)
	}
	// Unpinned by the owner, it stays unpinned; pinned again, it is first again.
	pin(cloud, false)
	mark()
	if got := pins(); slices.Contains(got, cloud) {
		t.Fatalf("pinned again after the owner unpinned it: %v", got)
	}
	pin(cloud, true)
	if got := pins(); got[0] != cloud {
		t.Fatalf("pinned by the owner = %v, want %d first", got, cloud)
	}
}
