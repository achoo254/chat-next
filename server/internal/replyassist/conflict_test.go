package replyassist

import (
	"context"
	"testing"

	appv1 "app.local/server/gen/app/v1"
)

// learnt is what a run found about the peer: a summary and an open item.
func learnt(f *fixture, summary, item string) func(*appv1.PutChatAnalysisRequest) {
	return func(m *appv1.PutChatAnalysisRequest) {
		m.ProfileUpdates = []*appv1.ContactAIUpdate{{UserId: f.peer, AiSummary: summary, AiTopics: []string{summary}}}
		m.OpenItems = []*appv1.FoundOpenItem{{UserId: f.peer, Text: item, Direction: appv1.OpenItemDirection_OPEN_ITEM_DIRECTION_OWNER_OWES}}
	}
}

func (f *fixture) peerProfile() *appv1.ContactProfile {
	f.t.Helper()
	list, err := f.svc.ListContactProfiles(context.Background(), f.owner, appv1.ContactApp_CONTACT_APP_TELEGRAM)
	if err != nil {
		f.t.Fatal(err)
	}
	for _, p := range list {
		if p.GetUserId() == f.peer {
			return p
		}
	}
	f.t.Fatal("no profile of the peer")
	return nil
}

// A result keeps what the owner changed in a profile since the run began:
// their own text stays, the analysis and the open items are stored.
func TestRunKeepsAProfileEditedMeanwhile(t *testing.T) {
	for name, edit := range map[string]*appv1.UpsertContactProfileRequest{
		"summary": {AiSummary: new("chủ tự viết"), AiTopics: &appv1.ContactTopics{Topics: []string{"chủ tự viết"}}},
		"notes":   {Notes: "ghi chú mới"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.profile(f.peer)
			f.post(dmChat, f.peer, "hỏi", 0)
			b := f.begin(dmChat, false)
			edit.UserId, edit.Role = f.peer, appv1.ContactRole_CONTACT_ROLE_COLLEAGUE
			edited, err := f.svc.UpsertContactProfile(context.Background(), f.owner, edit)
			if err != nil {
				t.Fatal(err)
			}
			if out, err := f.put(dmChat, b, learnt(f, "AI viết", "Gửi báo cáo")); err != nil || !out.GetStored() {
				t.Fatalf("result: %v, %v", out, err)
			}
			got := f.peerProfile()
			if got.GetAiSummary() != edited.GetAiSummary() || got.GetNotes() != edited.GetNotes() {
				t.Fatalf("the owner's edit was overwritten: %v, want %v", got, edited)
			}
			if got.GetOpenItemCount() != 1 {
				t.Fatalf("%d open items, want 1", got.GetOpenItemCount())
			}
		})
	}
}

// Nothing changed meanwhile: one result brings both the summary and the
// open item of a person.
func TestRunStoresSummaryAndItemOfOnePerson(t *testing.T) {
	f := newFixture(t)
	f.profile(f.peer)
	f.post(dmChat, f.peer, "hỏi", 0)
	if out, err := f.put(dmChat, f.begin(dmChat, false), learnt(f, "AI viết", "Gửi báo cáo")); err != nil || !out.GetStored() {
		t.Fatalf("result: %v, %v", out, err)
	}
	if got := f.peerProfile(); got.GetAiSummary() != "AI viết" || got.GetOpenItemCount() != 1 {
		t.Fatalf("stored: %v", got)
	}
}

// Two runs in different chats began from the same profile: the second
// result would undo the first one's summary, so only the first writes it.
func TestRunsOfTwoChatsDoNotOverwriteEachOther(t *testing.T) {
	f := newFixture(t)
	f.profile(f.peer)
	f.post(dmChat, f.peer, "riêng", 0)
	f.post(groupChat, f.peer, "chung", 0)
	dm, group := f.begin(dmChat, false), f.begin(groupChat, false)
	if _, err := f.put(dmChat, dm, learnt(f, "từ chat riêng", "việc riêng")); err != nil {
		t.Fatal(err)
	}
	if out, err := f.put(groupChat, group, learnt(f, "từ nhóm", "việc nhóm")); err != nil || !out.GetStored() {
		t.Fatalf("second result: %v, %v", out, err)
	}
	if got := f.peerProfile(); got.GetAiSummary() != "từ chat riêng" || got.GetOpenItemCount() != 2 {
		t.Fatalf("after both: %v", got)
	}
}

// A profile removed and added again during a run is another one: what the
// run read of the old one is not written to it, neither text nor items.
func TestRunLeavesARecreatedProfileAlone(t *testing.T) {
	f := newFixture(t)
	f.profile(f.peer)
	f.post(dmChat, f.peer, "hỏi", 0)
	b := f.begin(dmChat, false)
	if err := f.svc.DeleteContactProfile(context.Background(), f.owner, f.peer); err != nil {
		t.Fatal(err)
	}
	f.profile(f.peer)
	if out, err := f.put(dmChat, b, learnt(f, "AI viết", "Gửi báo cáo")); err != nil || !out.GetStored() {
		t.Fatalf("result: %v, %v", out, err)
	}
	if got := f.peerProfile(); got.GetAiSummary() != "" || got.GetOpenItemCount() != 0 {
		t.Fatalf("the new profile got the old run's findings: %v", got)
	}
}
