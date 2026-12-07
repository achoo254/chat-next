package botapi

import (
	"context"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/botadmin"
	"app.local/server/internal/botapi/wire"
	"connectrpc.com/connect"
)

func systemSpec(role, username string) botadmin.SystemBot {
	return botadmin.SystemBot{Role: role, Username: username, Name: "System", Description: "Hi", About: "About"}
}

// A system bot edits its own message in process: plain text, the keyboard
// replaced or removed, the same edit again is no error; other bots and
// other messages are refused.
func TestEditAsSystemBot(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	sys, err := h.Admin.EnsureSystemBot(ctx, systemSpec(botadmin.RoleIntel, "news_bot"))
	if err != nil {
		t.Fatal(err)
	}
	user := h.User("reader")
	chatID, err := h.Chat.BotNoticeChat(ctx, sys.ID, user)
	if err != nil || chatID == 0 {
		t.Fatalf("notice chat = %d, %v", chatID, err)
	}
	data := "v1:ri:1"
	sent, err := h.api.SendAsSystemBot(ctx, sys.ID, OutgoingMessage{ChatID: chatID, Text: "first", RandomID: 7,
		ReplyMarkup: &wire.ReplyMarkup{InlineKeyboard: [][]wire.InlineButton{{{Text: "Read", CallbackData: &data}}}}})
	if err != nil {
		t.Fatal(err)
	}
	read := func() *appv1.Message {
		t.Helper()
		resp, err := h.Chat.GetHistory(ctx, user, &appv1.GetHistoryRequest{ChatId: chatID, Limit: 10})
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range resp.GetMessages() {
			if m.GetSeq() == sent.GetSeq() {
				return m
			}
		}
		t.Fatal("message gone")
		return nil
	}

	other := "v1:ri:2"
	keep := &wire.ReplyMarkup{InlineKeyboard: [][]wire.InlineButton{{{Text: "Other", CallbackData: &other}}}}
	if err := h.api.EditAsSystemBot(ctx, sys.ID, chatID, sent.GetSeq(), "**second** https://example.com", keep); err != nil {
		t.Fatal(err)
	}
	m := read()
	if m.GetText() != "**second** https://example.com" || m.GetLinkPreview() != nil {
		t.Fatalf("edited = %q, preview %v", m.GetText(), m.GetLinkPreview())
	}
	rows := m.GetReplyMarkup().GetInlineKeyboard().GetRows()
	if len(rows) != 1 || rows[0].GetButtons()[0].GetText() != "Other" {
		t.Fatalf("keyboard = %v", rows)
	}
	// The same edit again: no error.
	if err := h.api.EditAsSystemBot(ctx, sys.ID, chatID, sent.GetSeq(), "**second** https://example.com", keep); err != nil {
		t.Fatalf("same edit: %v", err)
	}
	// nil removes the keyboard.
	if err := h.api.EditAsSystemBot(ctx, sys.ID, chatID, sent.GetSeq(), "third", nil); err != nil {
		t.Fatal(err)
	}
	if m := read(); m.GetText() != "third" || m.GetReplyMarkup() != nil {
		t.Fatalf("after removing the keyboard = %q, %v", m.GetText(), m.GetReplyMarkup())
	}

	// A bot that is not a system bot cannot edit in process.
	owner := h.User("owner")
	botID, _ := h.Bot(owner, "plain_bot")
	if err := h.api.EditAsSystemBot(ctx, botID, chatID, sent.GetSeq(), "x", nil); err == nil {
		t.Fatal("a plain bot edited in process")
	}
	// A message of someone else is refused.
	mine := h.userSends(user, chatID, "hello")
	if err := h.api.EditAsSystemBot(ctx, sys.ID, chatID, mine.GetSeq(), "x", nil); connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("edit of the user's message: %v", err)
	}
}
