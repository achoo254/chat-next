package replyassist

import (
	"context"
	"errors"
	"testing"

	appv1 "app.local/server/gen/app/v1"
)

// A sent draft becomes a voice example of later runs and counts in the
// stats; a draft of a chat later hidden from AI is no example.
func TestDraftOutcomes(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.post(dmChat, f.peer, "xong chưa em", 0)
	b, err := f.svc.BeginChatAnalysis(ctx, f.owner, Begin{MachineID: 1, ChatID: dmChat})
	if err != nil {
		t.Fatal(err)
	}
	stored, err := f.svc.PutChatAnalysis(ctx, f.owner, PutResult{MachineID: 1, Request: &appv1.PutChatAnalysisRequest{
		RunId: b.GetRunId(), ChatId: dmChat, ThroughSeq: b.GetThroughSeq(), Model: "sonnet", ResultJson: `{"drafts":["a","b"]}`}})
	if err != nil {
		t.Fatal(err)
	}
	sent := f.post(dmChat, f.owner, "Dạ em gửi chiều nay ạ", 0)
	record := func(m *appv1.RecordDraftOutcomeRequest) error {
		m.AnalysisId = stored.GetAnalysisId()
		return f.svc.RecordDraftOutcome(ctx, f.owner, m)
	}
	if err := record(&appv1.RecordDraftOutcomeRequest{DraftIndex: 0, Outcome: appv1.DraftOutcome_DRAFT_OUTCOME_EDITED,
		EditRatio: 0.2, SentSeq: sent, DraftText: "Dạ em gửi chiều nay"}); err != nil {
		t.Fatal(err)
	}
	if err := record(&appv1.RecordDraftOutcomeRequest{DraftIndex: 1, Outcome: appv1.DraftOutcome_DRAFT_OUTCOME_DISCARDED}); err != nil {
		t.Fatal(err)
	}
	// The card shows which draft was sent, on every device; a dropped one is none.
	got := f.get(dmChat).GetSentDrafts()
	if len(got) != 1 || got[0].GetDraftIndex() != 0 || got[0].GetOutcome() != appv1.DraftOutcome_DRAFT_OUTCOME_EDITED {
		t.Fatalf("sent drafts: %v", got)
	}
	if n := len(f.ann.analyses); n != 2 {
		t.Fatalf("%d announcements: the stored result and the sent draft", n)
	}
	for name, bad := range map[string]*appv1.RecordDraftOutcomeRequest{
		"no sent message":     {DraftIndex: 2, Outcome: appv1.DraftOutcome_DRAFT_OUTCOME_SENT},
		"message of the peer": {DraftIndex: 2, Outcome: appv1.DraftOutcome_DRAFT_OUTCOME_SENT, SentSeq: 1},
		"index out of range":  {DraftIndex: 3, Outcome: appv1.DraftOutcome_DRAFT_OUTCOME_DISCARDED},
		"ratio above one":     {DraftIndex: 2, Outcome: appv1.DraftOutcome_DRAFT_OUTCOME_EDITED, SentSeq: sent, EditRatio: 1.5},
	} {
		if err := record(bad); err == nil {
			t.Errorf("%s: recorded", name)
		}
	}
	if err := f.svc.RecordDraftOutcome(ctx, f.mate, &appv1.RecordDraftOutcomeRequest{AnalysisId: stored.GetAnalysisId(),
		Outcome: appv1.DraftOutcome_DRAFT_OUTCOME_DISCARDED}); !errors.Is(err, ErrAnalysisNotFound) {
		t.Fatalf("another user's analysis: %v", err)
	}
	stats, err := f.svc.GetReplyStats(ctx, f.owner)
	if err != nil || stats.GetEditedLight() != 1 || stats.GetDiscarded() != 1 || stats.GetSent() != 0 || stats.GetRuns() != 1 {
		t.Fatalf("stats: %v, %v", stats, err)
	}
	f.post(groupChat, f.peer, "hỏi", 0)
	b, err = f.svc.BeginChatAnalysis(ctx, f.owner, Begin{MachineID: 1, ChatID: groupChat})
	if err != nil || len(b.GetVoiceExamples()) != 1 || b.GetVoiceExamples()[0].GetSent() != "Dạ em gửi chiều nay ạ" {
		t.Fatalf("voice examples: %v, %v", b.GetVoiceExamples(), err)
	}
	f.exec(`UPDATE chat_members SET hidden_from_ai = true WHERE chat_id = $1 AND user_id = $2`, dmChat, f.owner)
	if b, err = f.svc.BeginChatAnalysis(ctx, f.owner, Begin{MachineID: 1, ChatID: groupChat}); err != nil ||
		len(b.GetVoiceExamples()) != 0 {
		t.Fatalf("voice examples of a hidden chat: %v, %v", b.GetVoiceExamples(), err)
	}
}

// Candidates are the people who wrote the most without a profile; a
// machine's guess is kept only for such people.
func TestContactCandidates(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	for range 3 {
		f.post(groupChat, f.mate, "tin", 0)
	}
	f.post(dmChat, f.peer, "tin", 0)
	f.post(zaloChat, f.zalo, "tin", 0)
	f.post(foreignChat, f.stranger, "tin", 0)
	if _, err := f.svc.UpsertContactProfile(ctx, f.owner, &appv1.UpsertContactProfileRequest{
		UserId: f.peer, Role: appv1.ContactRole_CONTACT_ROLE_COLLEAGUE}); err != nil {
		t.Fatal(err)
	}
	n, err := f.svc.PutContactSuggestions(ctx, f.owner, []*appv1.ContactSuggestion{
		{UserId: f.mate, Role: appv1.ContactRole_CONTACT_ROLE_BOSS},
		{UserId: f.peer, Role: appv1.ContactRole_CONTACT_ROLE_BOSS},
		{UserId: f.stranger, Role: appv1.ContactRole_CONTACT_ROLE_BOSS},
	})
	if err != nil || n != 1 {
		t.Fatalf("suggestions kept: %d, %v", n, err)
	}
	list, err := f.svc.ListContactCandidates(ctx, f.owner)
	if err != nil || len(list) != 2 {
		t.Fatalf("candidates: %v, %v", list, err)
	}
	if list[0].GetUserId() != f.mate || list[0].GetMessageCount() != 3 || list[0].GetSuggestedRole() != appv1.ContactRole_CONTACT_ROLE_BOSS ||
		list[1].GetUserId() != f.zalo || list[1].GetApp() != appv1.ContactApp_CONTACT_APP_ZALO {
		t.Fatalf("candidates: %v", list)
	}
}
