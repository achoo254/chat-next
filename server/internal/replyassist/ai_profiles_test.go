package replyassist

import (
	"context"
	"errors"
	"testing"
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
