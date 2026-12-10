package replyassist

import (
	"context"
	"errors"
	"strings"
	"testing"

	appv1 "app.local/server/gen/app/v1"
)

// Instructions go to runs of that chat, are kept while it is hidden (no run
// begins then) and go away once the owner leaves or erases the account.
func TestChatInstructions(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	set := func(chatID int64, text string) error {
		_, err := f.svc.SetChatAiSettings(ctx, f.owner, &appv1.ChatAiSettings{ChatId: chatID, Instructions: text})
		return err
	}
	if err := set(dmChat, "  Trả lời ngắn.  "); err != nil {
		t.Fatal(err)
	}
	if len(f.ann.analyses) != 1 || f.ann.analyses[0] != dmChat {
		t.Fatalf("announced %v", f.ann.analyses)
	}
	if got, err := f.svc.GetChatAiSettings(ctx, f.owner, groupChat); err != nil || got.GetInstructions() != "" {
		t.Fatalf("another chat: %v, %v", got, err)
	}
	// Any app's chat has them, for the AI panel; only of chats the owner is in.
	if err := set(zaloChat, strings.Repeat("ă", maxInstructions)); err != nil {
		t.Fatal(err)
	}
	if err := set(zaloChat, strings.Repeat("ă", maxInstructions+1)); err == nil {
		t.Fatal("too long instructions were kept")
	}
	if err := set(plainChat, "x"); !errors.Is(err, ErrChatNotFound) {
		t.Fatalf("a chat the owner is not in: %v", err)
	}
	if _, err := f.svc.GetChatAiSettings(ctx, f.stranger, dmChat); !errors.Is(err, ErrChatNotFound) {
		t.Fatalf("another user's read: %v", err)
	}
	if got, err := f.svc.GetChatAiSettings(ctx, f.peer, dmChat); err != nil || got.GetInstructions() != "" {
		t.Fatalf("the other person sees the owner's instructions: %v, %v", got, err)
	}
	list, err := f.svc.ListChatAiSettings(ctx, f.owner)
	if err != nil || len(list) != 2 {
		t.Fatalf("listed %v, %v", list, err)
	}

	// Rows of older apps that kept only a trigger are not listed.
	f.exec(`INSERT INTO chat_ai_settings (owner_id, chat_id, reply_trigger) VALUES ($1, $2, 'manual')`, f.owner, groupChat)
	if list, err := f.svc.ListChatAiSettings(ctx, f.owner); err != nil || len(list) != 2 {
		t.Fatalf("listed with a trigger-only row %v, %v", list, err)
	}
	f.exec(`DELETE FROM chat_ai_settings WHERE chat_id = $1`, groupChat)

	f.exec(`UPDATE chat_members SET hidden_from_ai = true WHERE chat_id = $1 AND user_id = $2`, dmChat, f.owner)
	if got, err := f.svc.GetChatAiSettings(ctx, f.owner, dmChat); err != nil || got.GetInstructions() != "Trả lời ngắn." {
		t.Fatalf("hidden: %v, %v", got, err)
	}
	stored := func() int { return f.count(`SELECT count(*) FROM chat_ai_settings WHERE owner_id = $1`, f.owner) }
	f.exec(`UPDATE chat_members SET left_at = now() WHERE chat_id = $1 AND user_id = $2`, dmChat, f.owner)
	if n := stored(); n != 1 {
		t.Fatalf("after leaving: %d rows", n)
	}
	// No instructions: no row.
	if err := set(zaloChat, " "); err != nil || stored() != 0 {
		t.Fatalf("cleared: %v, %d rows", err, stored())
	}
	if err := set(zaloChat, "x"); err != nil {
		t.Fatal(err)
	}
	f.exec(`UPDATE users SET deleted_at = now() WHERE id = $1`, f.owner)
	if n := stored(); n != 0 {
		t.Fatalf("after erasing the account: %d rows", n)
	}
}
