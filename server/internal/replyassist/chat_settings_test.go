package replyassist

import (
	"context"
	"errors"
	"strings"
	"testing"

	appv1 "app.local/server/gen/app/v1"
)

const (
	open   = appv1.ReplyTrigger_REPLY_TRIGGER_OPEN
	manual = appv1.ReplyTrigger_REPLY_TRIGGER_MANUAL
)

// A chat follows the default of its kind until it has a trigger of its own;
// an app that only knows the caps changes none of the defaults.
func TestWhenAnAnalysisRuns(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	expect := func(when string, dm, group appv1.ReplyTrigger) {
		t.Helper()
		for chatID, want := range map[int64]appv1.ReplyTrigger{dmChat: dm, groupChat: group} {
			got, err := f.svc.GetChatAnalysis(ctx, f.owner, chatID)
			if err != nil || got.GetTrigger() != want {
				t.Fatalf("%s: chat %d: %v, %v; want %v", when, chatID, got.GetTrigger(), err, want)
			}
		}
	}
	expect("at first", open, open)

	set := func(in *appv1.ReplySettings) *appv1.ReplySettings {
		t.Helper()
		out, err := f.svc.SetReplySettings(ctx, f.owner, in)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	set(&appv1.ReplySettings{DailyCap: 60, OpusCap: 15, GroupTrigger: manual, Model: appv1.ReplyModel_REPLY_MODEL_SONNET})
	expect("groups by hand", open, manual)
	// What an older app sends.
	out := set(&appv1.ReplySettings{DailyCap: 40, OpusCap: 5})
	if out.GetPrivateTrigger() != open || out.GetGroupTrigger() != manual || out.GetModel() != appv1.ReplyModel_REPLY_MODEL_SONNET || out.GetDailyCap() != 40 {
		t.Fatalf("the caps alone changed the defaults: %v", out)
	}
	expect("after the caps alone", open, manual)

	for chatID, trigger := range map[int64]appv1.ReplyTrigger{dmChat: manual, groupChat: open} {
		if _, err := f.svc.SetChatAiSettings(ctx, f.owner, &appv1.ChatAiSettings{ChatId: chatID, Trigger: trigger}); err != nil {
			t.Fatal(err)
		}
	}
	expect("by their own", manual, open)
	if _, err := f.svc.SetReplySettings(ctx, f.owner, &appv1.ReplySettings{DailyCap: 40, OpusCap: 5, Model: 99}); err == nil {
		t.Fatal("an unknown model was kept")
	}
}

func TestModelOfARun(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	if _, err := f.svc.UpsertContactProfile(ctx, f.owner, &appv1.UpsertContactProfileRequest{
		UserId: f.peer, Role: appv1.ContactRole_CONTACT_ROLE_BOSS}); err != nil {
		t.Fatal(err)
	}
	f.post(dmChat, f.peer, "sếp hỏi", 0)
	f.post(groupChat, f.mate, "chào", 0)
	opus := func(chatID int64, deep bool) bool {
		t.Helper()
		b, err := f.svc.BeginChatAnalysis(ctx, f.owner, Begin{MachineID: 1, ChatID: chatID, Deep: deep})
		if err != nil {
			t.Fatal(err)
		}
		return b.GetOpus()
	}
	model := func(chatID int64, m appv1.ReplyModel) {
		t.Helper()
		if _, err := f.svc.SetChatAiSettings(ctx, f.owner, &appv1.ChatAiSettings{ChatId: chatID, Model: m}); err != nil {
			t.Fatal(err)
		}
	}
	if !opus(dmChat, false) || opus(groupChat, false) {
		t.Fatal("auto: the strong model is for the boss only")
	}
	model(dmChat, appv1.ReplyModel_REPLY_MODEL_SONNET)
	if opus(dmChat, false) || !opus(dmChat, true) {
		t.Fatal("sonnet: the boss gets the standard model, a deep run the strong one")
	}
	model(groupChat, appv1.ReplyModel_REPLY_MODEL_OPUS)
	if !opus(groupChat, false) {
		t.Fatal("opus: the strong model while its cap lasts")
	}
	if _, err := f.svc.SetReplySettings(ctx, f.owner, &appv1.ReplySettings{DailyCap: 60, OpusCap: 3}); err != nil {
		t.Fatal(err)
	}
	if opus(groupChat, false) {
		t.Fatal("the strong model ran past its cap")
	}
	// The default of a chat with no model of its own.
	if _, err := f.svc.SetReplySettings(ctx, f.owner, &appv1.ReplySettings{DailyCap: 60, OpusCap: 60, Model: appv1.ReplyModel_REPLY_MODEL_OPUS}); err != nil {
		t.Fatal(err)
	}
	model(groupChat, appv1.ReplyModel_REPLY_MODEL_UNSPECIFIED)
	if !opus(groupChat, false) {
		t.Fatal("the default model was not used")
	}
}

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
	b, err := f.svc.BeginChatAnalysis(ctx, f.owner, Begin{MachineID: 1, ChatID: dmChat})
	if err != nil || b.GetInstructions() != "Trả lời ngắn." {
		t.Fatalf("the run: %q, %v", b.GetInstructions(), err)
	}
	if b, err := f.svc.BeginChatAnalysis(ctx, f.owner, Begin{MachineID: 1, ChatID: groupChat}); err != nil || b.GetInstructions() != "" {
		t.Fatalf("another chat's run: %q, %v", b.GetInstructions(), err)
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

	f.exec(`UPDATE chat_members SET hidden_from_ai = true WHERE chat_id = $1 AND user_id = $2`, dmChat, f.owner)
	if _, err := f.svc.BeginChatAnalysis(ctx, f.owner, Begin{MachineID: 1, ChatID: dmChat}); !errors.Is(err, ErrHidden) {
		t.Fatalf("a run of a hidden chat: %v", err)
	}
	if got, err := f.svc.GetChatAiSettings(ctx, f.owner, dmChat); err != nil || got.GetInstructions() != "Trả lời ngắn." {
		t.Fatalf("hidden: %v, %v", got, err)
	}
	stored := func() int { return f.count(`SELECT count(*) FROM chat_ai_settings WHERE owner_id = $1`, f.owner) }
	f.exec(`UPDATE chat_members SET left_at = now() WHERE chat_id = $1 AND user_id = $2`, dmChat, f.owner)
	if n := stored(); n != 1 {
		t.Fatalf("after leaving: %d rows", n)
	}
	// All at their defaults: no row.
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
