package chat

import (
	"context"
	"errors"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"connectrpc.com/connect"
)

// inboxLevelsOf lists the dialog_inbox_level updates the user got, in order.
func (h *harness) inboxLevelsOf(userID int64) []appv1.InboxLevel {
	h.t.Helper()
	h.drain()
	var out []appv1.InboxLevel
	for _, u := range h.sink.updatesOf(userID) {
		if x := u.GetDialogInboxLevel(); x != nil {
			out = append(out, x.GetLevel())
		}
	}
	return out
}

func TestInboxLevelIsSetByTheMachineAndClearedByReadingOrWriting(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	a, b := h.user("a"), h.user("b")
	chatID := h.group(a, b)
	h.linkChat(a, chatID, "both")
	h.send(b, chatID, "Anh xem giúp em hợp đồng trước 5 giờ nhé?")

	got, err := h.svc.SetInboxLevel(ctx, a, chatID, InboxNow, 0.9)
	if err != nil {
		t.Fatal(err)
	}
	if !got.Applied || !got.Raised || got.Level != InboxNow || got.Title != "group" {
		t.Fatalf("now = %+v", got)
	}
	if d, _ := h.dialogOf(a, chatID); d.GetInboxLevel() != appv1.InboxLevel_INBOX_LEVEL_NOW {
		t.Fatalf("dialog = %v", d)
	}
	// Only the caller's dialog has it.
	if d, _ := h.dialogOf(b, chatID); d.GetInboxLevel() != appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED {
		t.Fatalf("other member's dialog = %v", d)
	}
	// The same level again changes nothing and raises no second push.
	if again, err := h.svc.SetInboxLevel(ctx, a, chatID, InboxNow, 0.95); err != nil || !again.Applied || again.Raised {
		t.Fatalf("again = %+v, %v", again, err)
	}
	// Jev unsure: later, whatever it picked.
	if unsure, err := h.svc.SetInboxLevel(ctx, a, chatID, InboxNow, 0.55); err != nil || unsure.Level != InboxLater || unsure.Raised {
		t.Fatalf("unsure = %+v, %v", unsure, err)
	}
	if info, err := h.svc.SetInboxLevel(ctx, a, chatID, InboxInfo, 0.8); err != nil || info.Level != InboxInfo {
		t.Fatalf("info = %+v, %v", info, err)
	}

	// Reading the chat to its newest message clears it.
	last := h.send(b, chatID, "Gấp lắm ạ").GetMessage().GetSeq()
	if _, err := h.svc.SetInboxLevel(ctx, a, chatID, InboxNow, 0.9); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.ReadHistory(ctx, a, chatID, last, 0); err != nil {
		t.Fatal(err)
	}
	if d, _ := h.dialogOf(a, chatID); d.GetInboxLevel() != appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED {
		t.Fatalf("after reading = %v", d)
	}
	// A level that comes after the read is not kept.
	if late, err := h.svc.SetInboxLevel(ctx, a, chatID, InboxNow, 0.9); err != nil || late.Applied || late.Level != InboxNone {
		t.Fatalf("after reading = %+v, %v", late, err)
	}

	// Writing in the chat clears it too.
	h.send(b, chatID, "Anh ơi?")
	if _, err := h.svc.SetInboxLevel(ctx, a, chatID, InboxLater, 0.9); err != nil {
		t.Fatal(err)
	}
	h.send(a, chatID, "Ừ anh xem rồi")
	if d, _ := h.dialogOf(a, chatID); d.GetInboxLevel() != appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED {
		t.Fatalf("after writing = %v", d)
	}

	want := []appv1.InboxLevel{
		appv1.InboxLevel_INBOX_LEVEL_NOW, appv1.InboxLevel_INBOX_LEVEL_LATER, appv1.InboxLevel_INBOX_LEVEL_INFO,
		appv1.InboxLevel_INBOX_LEVEL_NOW, appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED,
		appv1.InboxLevel_INBOX_LEVEL_LATER, appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED,
	}
	if levels := h.inboxLevelsOf(a); len(levels) != len(want) {
		t.Fatalf("updates = %v, want %v", levels, want)
	} else {
		for i := range want {
			if levels[i] != want[i] {
				t.Fatalf("updates = %v, want %v", levels, want)
			}
		}
	}
	if levels := h.inboxLevelsOf(b); len(levels) != 0 {
		t.Fatalf("other member got %v", levels)
	}
}

func TestInboxLevelIsRefusedForChatsThatAreNeverLevelled(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	a, b, stranger := h.user("a"), h.user("b"), h.user("stranger")

	bridged := h.group(a, b)
	h.linkChatTo("zalo", a, bridged, "both")
	h.send(b, bridged, "Chào anh")
	if got, err := h.svc.SetInboxLevel(ctx, a, bridged, InboxLater, 0.7); err != nil || !got.Applied {
		t.Fatalf("a Zalo chat: %+v, %v", got, err)
	}

	// Not the caller's chat.
	if _, err := h.svc.SetInboxLevel(ctx, stranger, bridged, InboxNow, 0.9); connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("a stranger's level: %v", err)
	}
	// Hidden from AI: refused, and the level it had stays untouched by the machine.
	if _, err := h.svc.SetDialogHiddenFromAI(ctx, a, bridged, true); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.SetInboxLevel(ctx, a, bridged, InboxNow, 0.9); !errors.Is(err, ErrInboxHidden) {
		t.Fatalf("hidden from AI: %v", err)
	}
	if d, _ := h.dialogOf(a, bridged); d.GetInboxLevel() == appv1.InboxLevel_INBOX_LEVEL_NOW {
		t.Fatalf("hidden chat levelled: %v", d)
	}

	// A chat of Chat itself, not of Telegram or Zalo.
	plain := h.group(a, b)
	h.send(b, plain, "Chào anh")
	if _, err := h.svc.SetInboxLevel(ctx, a, plain, InboxNow, 0.9); !errors.Is(err, ErrInboxNotBridged) {
		t.Fatalf("a chat of Chat: %v", err)
	}
	other := h.group(a, b)
	h.linkChatTo("slack", a, other, "both")
	h.send(b, other, "Chào anh")
	if _, err := h.svc.SetInboxLevel(ctx, a, other, InboxNow, 0.9); !errors.Is(err, ErrInboxNotBridged) {
		t.Fatalf("a chat of another app: %v", err)
	}

	// Muted.
	muted := h.group(a, b)
	h.linkChat(a, muted, "both")
	h.send(b, muted, "Chào anh")
	if _, err := h.svc.SetDialogMute(ctx, a, muted, 0, true); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.SetInboxLevel(ctx, a, muted, InboxNow, 0.9); !errors.Is(err, ErrInboxMuted) {
		t.Fatalf("muted: %v", err)
	}

	// Malformed picks.
	telegram := h.group(a, b)
	h.linkChat(a, telegram, "both")
	for _, bad := range []struct {
		level string
		sure  float64
	}{{InboxNone, 0.9}, {"urgent", 0.9}, {InboxNow, -0.1}, {InboxNow, 1.5}} {
		if _, err := h.svc.SetInboxLevel(ctx, a, telegram, bad.level, bad.sure); connect.CodeOf(err) != connect.CodeInvalidArgument {
			t.Fatalf("%+v: %v", bad, err)
		}
	}
}
