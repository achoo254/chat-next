package chat

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"testing"
	"time"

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

// arrive imports a message of a person of the other app into a linked chat
// of owner, as the bridge does when it arrives there; its seq.
func (h *harness) arrive(chatID, owner, from int64, text string) int64 {
	h.t.Helper()
	var seqs []int64
	err := h.importInto(chatID, owner, func(it *ImportTx) error {
		var err error
		seqs, err = it.Append(context.Background(), []ImportMessage{{FromID: from, Date: time.Now(), Text: text, Notify: true}})
		return err
	})
	if err != nil || len(seqs) != 1 {
		h.t.Fatalf("import: %v %v", seqs, err)
	}
	return seqs[0]
}

func TestInboxLevelIsSetByTheMachineAndClearedByReadingOrWriting(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	a, b := h.user("a"), h.user("b")
	chatID := h.group(a, b)
	h.linkChat(a, chatID, "both")
	lan := h.puppet(chatID, "lan")
	h.arrive(chatID, a, lan, "Anh xem giúp em hợp đồng trước 5 giờ nhé?")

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
	last := h.arrive(chatID, a, lan, "Gấp lắm ạ")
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
	h.arrive(chatID, a, lan, "Anh ơi?")
	if _, err := h.svc.SetInboxLevel(ctx, a, chatID, InboxLater, 0.9); err != nil {
		t.Fatal(err)
	}
	h.send(a, chatID, "Ừ anh xem rồi")
	if d, _ := h.dialogOf(a, chatID); d.GetInboxLevel() != appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED {
		t.Fatalf("after writing = %v", d)
	}

	// So does reading it in the other app.
	newest := h.arrive(chatID, a, lan, "Còn một việc nữa")
	if _, err := h.svc.SetInboxLevel(ctx, a, chatID, InboxNow, 0.9); err != nil {
		t.Fatal(err)
	}
	if err := h.importInto(chatID, a, func(it *ImportTx) error {
		_, err := it.MarkOwnerRead(ctx, newest)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if d, _ := h.dialogOf(a, chatID); d.GetInboxLevel() != appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED {
		t.Fatalf("after reading in the other app = %v", d)
	}

	want := []appv1.InboxLevel{
		appv1.InboxLevel_INBOX_LEVEL_NOW, appv1.InboxLevel_INBOX_LEVEL_LATER, appv1.InboxLevel_INBOX_LEVEL_INFO,
		appv1.InboxLevel_INBOX_LEVEL_NOW, appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED,
		appv1.InboxLevel_INBOX_LEVEL_LATER, appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED,
		appv1.InboxLevel_INBOX_LEVEL_NOW, appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED,
	}
	if levels := h.inboxLevelsOf(a); !slices.Equal(levels, want) {
		t.Fatalf("updates = %v, want %v", levels, want)
	}
	if levels := h.inboxLevelsOf(b); len(levels) != 0 {
		t.Fatalf("other member got %v", levels)
	}
}

func TestInboxLevelGoesWhenTheChatIsMutedHiddenOrTheSwitchTurnsOff(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	a := h.user("a")
	level := func(chatID int64) appv1.InboxLevel {
		t.Helper()
		d, _ := h.dialogOf(a, chatID)
		return d.GetInboxLevel()
	}
	newChat := func() int64 {
		t.Helper()
		chatID := h.group(a)
		h.linkChat(a, chatID, "both")
		h.arrive(chatID, a, h.puppet(chatID, "lan"+strconv.FormatInt(chatID, 10)), "Anh ơi")
		if _, err := h.svc.SetInboxLevel(ctx, a, chatID, InboxNow, 0.9); err != nil {
			t.Fatal(err)
		}
		return chatID
	}
	on := true
	if _, err := h.svc.SetAdvisorProfile(ctx, a, &appv1.SetAdvisorProfileRequest{InboxTriage: &on}); err != nil {
		t.Fatal(err)
	}

	muted := newChat()
	if _, err := h.svc.SetDialogMute(ctx, a, muted, 3600, false); err != nil {
		t.Fatal(err)
	}
	if got := level(muted); got != appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED {
		t.Fatalf("muted chat keeps %v", got)
	}
	hidden := newChat()
	if _, err := h.svc.SetDialogHiddenFromAI(ctx, a, hidden, true); err != nil {
		t.Fatal(err)
	}
	if got := level(hidden); got != appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED {
		t.Fatalf("hidden chat keeps %v", got)
	}
	first, second := newChat(), newChat()
	off := false
	if _, err := h.svc.SetAdvisorProfile(ctx, a, &appv1.SetAdvisorProfileRequest{InboxTriage: &off}); err != nil {
		t.Fatal(err)
	}
	if level(first) != appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED || level(second) != appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED {
		t.Fatalf("switch off keeps %v %v", level(first), level(second))
	}
	// Every clear reached the user's sessions.
	if levels := h.inboxLevelsOf(a); len(levels) != 8 || levels[len(levels)-1] != appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED {
		t.Fatalf("updates = %v", levels)
	}
}

func TestInboxLevelIsRefusedForChatsThatAreNeverLevelled(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	a, b, stranger := h.user("a"), h.user("b"), h.user("stranger")

	bridged := h.group(a, b)
	h.linkChatTo("zalo", a, bridged, "both")
	h.arrive(bridged, a, h.puppet(bridged, "lan"), "Chào anh")
	if got, err := h.svc.SetInboxLevel(ctx, a, bridged, InboxLater, 0.7); err != nil || !got.Applied {
		t.Fatalf("a Zalo chat: %+v, %v", got, err)
	}

	// Not the caller's chat.
	if _, err := h.svc.SetInboxLevel(ctx, stranger, bridged, InboxNow, 0.9); connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("a stranger's level: %v", err)
	}
	// Hidden from AI: refused, and the machine's level never lands.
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
	h.arrive(other, a, h.puppet(other, "minh"), "Chào anh")
	if _, err := h.svc.SetInboxLevel(ctx, a, other, InboxNow, 0.9); !errors.Is(err, ErrInboxNotBridged) {
		t.Fatalf("a chat of another app: %v", err)
	}

	// Muted.
	muted := h.group(a, b)
	h.linkChat(a, muted, "both")
	h.arrive(muted, a, h.puppet(muted, "tom"), "Chào anh")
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
