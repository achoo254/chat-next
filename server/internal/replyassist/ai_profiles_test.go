package replyassist

import (
	"context"
	"errors"
	"testing"

	appv1 "app.local/server/gen/app/v1"
)

// A chat's AI panel reads the profiles of the chat's members: what the owner
// wrote always, the AI summary only while AI working on that chat may read it, with
// the names shown and never a mark.
func TestChatProfilesForAI(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	f.profile(f.mate)
	f.exec(`UPDATE contact_profiles SET notes = 'gọi là anh Minh', ai_summary = $1, ai_topics = '{ký hợp đồng}', ai_name_marks = true, ai_name_refs = '{}' WHERE user_id = $2`,
		"chờ "+mark(f.peer)+" ký", f.mate)
	work := f.tgAccount()
	f.chat(otherChat, "group", work, f.owner, f.mate)

	got, err := f.svc.ChatProfilesForAI(ctx, f.owner, otherChat)
	if err != nil || len(got) != 1 || got[0].GetNotes() != "gọi là anh Minh" || got[0].GetAiSummary() != "chờ peer ký" || len(got[0].GetAiTopics()) != 1 {
		t.Fatalf("shown: %v %v", got, err)
	}

	// The summary names someone of a chat hidden from AI: withheld, the owner's notes stay.
	f.hide(dmChat, true)
	got, err = f.svc.ChatProfilesForAI(ctx, f.owner, otherChat)
	if err != nil || len(got) != 1 || got[0].GetNotes() != "gọi là anh Minh" || got[0].GetAiSummary() != "" || len(got[0].GetAiTopics()) != 0 {
		t.Fatalf("withheld: %v %v", got, err)
	}

	f.hide(otherChat, true)
	if _, err := f.svc.ChatProfilesForAI(ctx, f.owner, otherChat); !errors.Is(err, ErrHidden) {
		t.Fatalf("hidden chat: %v", err)
	}
	if _, err := f.svc.ChatProfilesForAI(ctx, f.owner, plainChat); !errors.Is(err, ErrChatNotFound) {
		t.Fatalf("not a member: %v", err)
	}
}

// AI fields saved from a proposal keep the chat they were written from: hiding
// it from AI withholds them everywhere, the owner's own edits name no chat.
func TestProposedAIFieldsKeepTheirChat(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	save := func(source int64, summary *string) (*appv1.ContactProfile, error) {
		return f.svc.UpsertContactProfile(ctx, f.owner, &appv1.UpsertContactProfileRequest{UserId: f.peer, DisplayName: "peer",
			Role: appv1.ContactRole_CONTACT_ROLE_BOSS, AiSummary: summary, AiSourceChatId: source})
	}
	if p, err := save(0, new("tự viết")); err != nil || p.GetAiUpdatedAt() != 0 {
		t.Fatalf("the owner's own text: %v %v", p, err)
	}
	for range 2 {
		if p, err := save(dmChat, new("đang duyệt OKR")); err != nil || p.GetAiUpdatedAt() == 0 {
			t.Fatalf("proposal: %v %v", p, err)
		}
	}
	if n := f.count(`SELECT cardinality(ai_source_chats) FROM contact_profiles WHERE user_id = $1`, f.peer); n != 1 {
		t.Fatalf("%d source chats, want 1", n)
	}
	read := func() string {
		t.Helper()
		got, err := f.svc.ChatProfilesForAI(ctx, f.owner, groupChat)
		if err != nil || len(got) != 1 {
			t.Fatalf("read: %v %v", got, err)
		}
		return got[0].GetAiSummary()
	}
	if got := read(); got != "đang duyệt OKR" {
		t.Fatalf("shown: %q", got)
	}
	f.hide(dmChat, true)
	if got := read(); got != "" {
		t.Fatalf("written from a hidden chat, still read: %q", got)
	}

	if _, err := save(plainChat, new("x")); !errors.Is(err, ErrChatNotFound) {
		t.Fatalf("a chat the owner is not in: %v", err)
	}
	if _, err := save(dmChat, nil); err == nil {
		t.Fatal("a source chat without AI fields was taken")
	}
}
