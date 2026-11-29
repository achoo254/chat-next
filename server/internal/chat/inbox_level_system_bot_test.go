package chat

import (
	"context"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"connectrpc.com/connect"
)

// The server raises the chat with the assistant to now after a reminder;
// writing in it or reading it to its newest message puts it back to none,
// and a muted chat keeps none.
func TestSystemBotInboxLevelIsRaisedByTheServerAndClearedByReadingOrWriting(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	user := h.user("lan")
	bot := h.bot(user, "tro_ly_bot")
	h.svc.SetSystemBot(bot)
	if err := h.svc.EnsureSystemBotChat(ctx, user); err != nil {
		t.Fatal(err)
	}
	chatID := h.assistantChat(user, bot)
	level := func() appv1.InboxLevel {
		t.Helper()
		d, _ := h.dialogOf(user, chatID)
		return d.GetInboxLevel()
	}

	got, err := h.svc.RaiseSystemBotInbox(ctx, user, chatID)
	if err != nil {
		t.Fatal(err)
	}
	if !got.Applied || !got.Raised || got.Level != InboxNow || got.Title != "tro_ly_bot" {
		t.Fatalf("raise = %+v", got)
	}
	if level() != appv1.InboxLevel_INBOX_LEVEL_NOW {
		t.Fatal("the dialog is not at now")
	}
	if again, err := h.svc.RaiseSystemBotInbox(ctx, user, chatID); err != nil || !again.Applied || again.Raised {
		t.Fatalf("again = %+v, %v", again, err)
	}

	// Writing in it clears it.
	sent := h.send(user, chatID, "cảm ơn")
	if level() != appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED {
		t.Fatal("writing kept the level")
	}
	// So does reading it to its newest message.
	if _, err := h.svc.RaiseSystemBotInbox(ctx, user, chatID); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.ReadHistory(ctx, user, chatID, sent.GetMessage().GetSeq(), 0); err != nil {
		t.Fatal(err)
	}
	if level() != appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED {
		t.Fatal("reading kept the level")
	}

	// A muted chat keeps none.
	if _, err := h.svc.SetDialogMute(ctx, user, chatID, 0, true); err != nil {
		t.Fatal(err)
	}
	if muted, err := h.svc.RaiseSystemBotInbox(ctx, user, chatID); err != nil || muted.Applied || muted.Raised {
		t.Fatalf("muted = %+v, %v", muted, err)
	}
	if level() != appv1.InboxLevel_INBOX_LEVEL_UNSPECIFIED {
		t.Fatal("a muted chat got a level")
	}

	// Any other chat is refused.
	other := h.user("minh")
	group := h.group(user, other)
	if _, err := h.svc.RaiseSystemBotInbox(ctx, user, group); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("another chat: %v", err)
	}
	if levels := h.inboxLevelsOf(other); len(levels) != 0 {
		t.Fatalf("other user got %v", levels)
	}
}
