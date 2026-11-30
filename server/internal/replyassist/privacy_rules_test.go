package replyassist

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
)

func (f *fixture) begin(chatID int64, deep bool) *appv1.BeginChatAnalysisResponse {
	f.t.Helper()
	b, err := f.svc.BeginChatAnalysis(context.Background(), f.owner, Begin{MachineID: 1, ChatID: chatID, Deep: deep})
	if err != nil {
		f.t.Fatal(err)
	}
	return b
}

// put stores a result of run b of chatID, changed by edit when not nil.
func (f *fixture) put(chatID int64, b *appv1.BeginChatAnalysisResponse, edit func(*appv1.PutChatAnalysisRequest)) (*appv1.PutChatAnalysisResponse, error) {
	m := &appv1.PutChatAnalysisRequest{RunId: b.GetRunId(), ChatId: chatID, ThroughSeq: b.GetThroughSeq(), Model: "sonnet", ResultJson: `{}`}
	if edit != nil {
		edit(m)
	}
	return f.svc.PutChatAnalysis(context.Background(), f.owner, PutResult{MachineID: 1, Request: m})
}

func (f *fixture) profile(userID int64) *appv1.ContactProfile {
	f.t.Helper()
	p, err := f.svc.UpsertContactProfile(context.Background(), f.owner, &appv1.UpsertContactProfileRequest{
		UserId: userID, Role: appv1.ContactRole_CONTACT_ROLE_COLLEAGUE})
	if err != nil {
		f.t.Fatal(err)
	}
	return p
}

func (f *fixture) hide(chatID int64, hidden bool) {
	f.t.Helper()
	f.exec(`UPDATE chat_members SET hidden_from_ai = $3 WHERE chat_id = $1 AND user_id = $2`, chatID, f.owner, hidden)
}

// Asking again with no new message replaces the stored analysis; a run that
// began before it was stored does not, unless it is the deeper one.
func TestRunAskedAgainReplacesTheStoredAnalysis(t *testing.T) {
	f := newFixture(t)
	f.post(dmChat, f.peer, "hỏi", 0)
	early, earlyDeep, first := f.begin(dmChat, false), f.begin(dmChat, true), f.begin(dmChat, false)
	if out, err := f.put(dmChat, first, nil); err != nil || !out.GetStored() {
		t.Fatalf("first: %v, %v", out, err)
	}
	if out, err := f.put(dmChat, early, nil); err != nil || out.GetStored() {
		t.Fatalf("an earlier run that finished late: %v, %v", out, err)
	}
	if out, err := f.put(dmChat, earlyDeep, nil); err != nil || !out.GetStored() {
		t.Fatalf("an earlier deep run over a plain result: %v, %v", out, err)
	}
	for _, deep := range []bool{true, false} {
		out, err := f.put(dmChat, f.begin(dmChat, deep), nil)
		if err != nil || !out.GetStored() {
			t.Fatalf("asked again (deep %v): %v, %v", deep, out, err)
		}
		got, err := f.svc.GetChatAnalysis(context.Background(), f.owner, dmChat)
		if err != nil || got.GetAnalysis().GetId() != out.GetAnalysisId() || got.GetAnalysis().GetDeep() != deep {
			t.Fatalf("shown after asking again (deep %v): %v, %v", deep, got.GetAnalysis(), err)
		}
	}
}

// A run in another chat reads neither the AI fields an analysis of a chat
// hidden from AI wrote nor that chat's open items, and changes neither. The
// owner still sees both, and showing the chat to AI again gives them back.
func TestHiddenSourcesAreKeptFromOtherChatsRuns(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.profile(f.peer)
	findings := func(summary, item string) func(*appv1.PutChatAnalysisRequest) {
		return func(m *appv1.PutChatAnalysisRequest) {
			m.ProfileUpdates = []*appv1.ContactAIUpdate{{UserId: f.peer, AiSummary: summary, AiTopics: []string{summary}}}
			m.OpenItems = []*appv1.FoundOpenItem{{UserId: f.peer, Text: item, Direction: appv1.OpenItemDirection_OPEN_ITEM_DIRECTION_OWNER_OWES}}
		}
	}
	summary := func() string {
		t.Helper()
		got, err := f.svc.GetChatAnalysis(ctx, f.owner, groupChat)
		if err != nil || len(got.GetProfiles()) != 1 {
			t.Fatalf("the owner's view: %v, %v", got, err)
		}
		return got.GetProfiles()[0].GetAiSummary()
	}
	f.post(dmChat, f.peer, "riêng", 0)
	if _, err := f.put(dmChat, f.begin(dmChat, false), findings("từ chat riêng", "việc riêng")); err != nil {
		t.Fatal(err)
	}
	f.post(groupChat, f.peer, "chung", 0)
	if _, err := f.put(groupChat, f.begin(groupChat, false), findings("riêng và nhóm", "việc nhóm")); err != nil {
		t.Fatal(err)
	}

	f.hide(dmChat, true)
	b := f.begin(groupChat, false)
	if p := b.GetProfiles()[0]; p.GetAiSummary() != "" || len(p.GetAiTopics()) != 0 {
		t.Fatalf("AI fields of a hidden source handed to a run: %v", p)
	}
	if items := b.GetOpenItems(); len(items) != 1 || items[0].GetText() != "việc nhóm" {
		t.Fatalf("open items handed to a run: %v", items)
	}
	if out, err := f.put(groupChat, b, findings("chỉ nhóm", "việc nhóm")); err != nil || !out.GetStored() {
		t.Fatalf("group result: %v, %v", out, err)
	}
	if got := summary(); got != "riêng và nhóm" {
		t.Fatalf("the owner sees %q", got)
	}
	if items, err := f.svc.ListOpenItems(ctx, f.owner, f.peer, false); err != nil || len(items) != 2 {
		t.Fatalf("the owner's open items: %v, %v", items, err)
	}

	f.hide(dmChat, false)
	if b := f.begin(groupChat, false); b.GetProfiles()[0].GetAiSummary() != "riêng và nhóm" || len(b.GetOpenItems()) != 2 {
		t.Fatalf("after showing the chat again: %v", b)
	}

	// Emptied by the owner, the fields start anew.
	f.hide(dmChat, true)
	if _, err := f.svc.UpsertContactProfile(ctx, f.owner, &appv1.UpsertContactProfileRequest{UserId: f.peer,
		Role: appv1.ContactRole_CONTACT_ROLE_COLLEAGUE, AiSummary: new(""), AiTopics: &appv1.ContactTopics{}}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.put(groupChat, f.begin(groupChat, false), findings("chỉ nhóm", "việc nhóm")); err != nil {
		t.Fatal(err)
	}
	if b := f.begin(groupChat, false); b.GetProfiles()[0].GetAiSummary() != "chỉ nhóm" {
		t.Fatalf("after emptying the fields: %v", b.GetProfiles())
	}
}

// Hiding a chat while a result or a draft outcome is being stored leaves
// nothing behind: the write waits for it and is refused. The chat row is
// locked before the member row, as package chat does; a write that took
// them the other way round would deadlock here.
func TestHidingWhileWritingLeavesNothing(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.post(dmChat, f.peer, "hỏi", 0)
	stored, err := f.put(dmChat, f.begin(dmChat, false), nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name  string
		write func() error
		want  error
	}{
		{"draft outcome", func() error {
			return f.svc.RecordDraftOutcome(ctx, f.owner, &appv1.RecordDraftOutcomeRequest{
				AnalysisId: stored.GetAnalysisId(), Outcome: appv1.DraftOutcome_DRAFT_OUTCOME_DISCARDED})
		}, ErrAnalysisNotFound},
		{"result", func() func() error {
			b := f.begin(dmChat, false)
			return func() error { _, err := f.put(dmChat, b, nil); return err }
		}(), ErrHidden},
	} {
		f.hide(dmChat, false)
		tx, err := f.st.Pool().Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(ctx, `SELECT 1 FROM chats WHERE id = $1 FOR UPDATE`, dmChat); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() { done <- c.write() }()
		select {
		case err := <-done:
			t.Errorf("%s did not wait for the hiding: %v", c.name, err)
			done <- err
		case <-time.After(300 * time.Millisecond):
		}
		if _, err := tx.Exec(ctx, `UPDATE chat_members SET hidden_from_ai = true WHERE chat_id = $1 AND user_id = $2`, dmChat, f.owner); err != nil {
			t.Fatalf("%s: hiding the chat: %v", c.name, err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		if err := <-done; !errors.Is(err, c.want) {
			t.Errorf("%s: err = %v, want %v", c.name, err, c.want)
		}
	}
	if n := f.count(`SELECT (SELECT count(*) FROM chat_reply_analyses) + (SELECT count(*) FROM reply_draft_outcomes)`); n != 0 {
		t.Fatalf("%d rows left of a hidden chat", n)
	}
}

// Deleting a chat hidden from AI does not give what it wrote back to AI;
// the owner still sees it until they empty it. A chat that was not hidden
// changes nothing when it is deleted.
func TestDeletedHiddenSourceStaysWithheld(t *testing.T) {
	for _, hidden := range []bool{true, false} {
		f := newFixture(t)
		ctx := context.Background()
		f.profile(f.peer)
		f.post(groupChat, f.peer, "hỏi", 0)
		if _, err := f.put(groupChat, f.begin(groupChat, false), func(m *appv1.PutChatAnalysisRequest) {
			m.ProfileUpdates = []*appv1.ContactAIUpdate{{UserId: f.peer, AiSummary: "từ nhóm"}}
		}); err != nil {
			t.Fatal(err)
		}
		f.hide(groupChat, hidden)
		f.exec(`DELETE FROM chat_members WHERE chat_id = $1`, groupChat)
		f.exec(`UPDATE chats SET deleted_at = now() WHERE id = $1`, groupChat)
		want := "từ nhóm"
		if hidden {
			want = ""
		}
		if got := f.begin(dmChat, false).GetProfiles()[0].GetAiSummary(); got != want {
			t.Fatalf("hidden %v: a run reads %q after the chat was deleted", hidden, got)
		}
		list, err := f.svc.ListContactProfiles(ctx, f.owner, appv1.ContactApp_CONTACT_APP_TELEGRAM)
		if err != nil || len(list) != 1 || list[0].GetAiSummary() != "từ nhóm" {
			t.Fatalf("hidden %v: the owner sees %v, %v", hidden, list, err)
		}
		if _, err := f.svc.UpsertContactProfile(ctx, f.owner, &appv1.UpsertContactProfileRequest{UserId: f.peer,
			Role: appv1.ContactRole_CONTACT_ROLE_COLLEAGUE, AiSummary: new("")}); err != nil {
			t.Fatal(err)
		}
		f.post(dmChat, f.peer, "hỏi", 0)
		if _, err := f.put(dmChat, f.begin(dmChat, false), func(m *appv1.PutChatAnalysisRequest) {
			m.ProfileUpdates = []*appv1.ContactAIUpdate{{UserId: f.peer, AiSummary: "từ chat riêng"}}
		}); err != nil {
			t.Fatal(err)
		}
		if got := f.begin(dmChat, false).GetProfiles()[0].GetAiSummary(); got != "từ chat riêng" {
			t.Fatalf("hidden %v: after emptying the field a run reads %q", hidden, got)
		}
	}
}

// An item put off between being read and being marked is not reminded, and
// is when its new due time comes.
func TestItemPutOffWhileRemindingWaits(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	r, n := f.newReminders(t)
	f.profile(f.peer)
	id := f.item(f.peer, dmChat, "Gửi báo cáo", f.clock.Add(-time.Hour), "open")
	putOff := f.tx()
	f.in(putOff, `UPDATE contact_open_items SET due_at = $1`, f.clock.Add(time.Hour))
	reminding := async(func() error { return r.remindOwner(ctx, f.owner) })
	f.waitBlocked(1)
	if err := putOff.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	finished(t, "the reminder", reminding)
	if sent := n.take(); len(sent) != 0 || f.reminded(id) {
		t.Fatalf("reminded of the old due time: %q", sent)
	}
	f.clock = f.clock.Add(2 * time.Hour)
	if err := r.remindOwner(ctx, f.owner); err != nil {
		t.Fatal(err)
	}
	if sent := n.take(); len(sent) != 1 || !strings.Contains(sent[0], "hạn 11:00 29/11/2026") {
		t.Fatalf("at the new due time: %q", sent)
	}
}

// A result of a history the owner cleared during the run is dropped.
func TestHistoryClearedDuringTheRunDropsItsResult(t *testing.T) {
	f := newFixture(t)
	f.post(dmChat, f.peer, "hỏi", 0)
	b := f.begin(dmChat, false)
	f.exec(`UPDATE chat_members SET visible_from_seq = 2 WHERE chat_id = $1 AND user_id = $2`, dmChat, f.owner)
	if out, err := f.put(dmChat, b, nil); err != nil || out.GetStored() {
		t.Fatalf("result of a cleared history: %v, %v", out, err)
	}
	if n := f.count(`SELECT count(*) FROM chat_reply_analyses`); n != 0 {
		t.Fatalf("%d analyses kept", n)
	}
}

// Findings out of their bounds are dropped one by one; the result stays. A
// result the database refuses is the machine's fault, not the server's.
func TestBadFindingsDoNotLoseTheResult(t *testing.T) {
	f := newFixture(t)
	f.profile(f.peer)
	f.post(dmChat, f.peer, "hỏi", 0)
	owes := appv1.OpenItemDirection_OPEN_ITEM_DIRECTION_OWNER_OWES
	out, err := f.put(dmChat, f.begin(dmChat, false), func(m *appv1.PutChatAnalysisRequest) {
		m.ProfileUpdates = []*appv1.ContactAIUpdate{{UserId: f.peer, AiSummary: "bỏ", AiTopics: []string{"hai\ndòng"}}}
		m.OpenItems = []*appv1.FoundOpenItem{
			{UserId: f.peer, Text: " ", Direction: owes},
			{UserId: f.peer, Text: "hạn quá xa", Direction: owes, DueAt: 1 << 45},
			{UserId: f.peer, Text: "giữ", Direction: owes},
		}
	})
	if err != nil || !out.GetStored() {
		t.Fatalf("result with bad findings: %v, %v", out, err)
	}
	if n := f.count(`SELECT count(*) FROM contact_open_items WHERE text = 'giữ'`); n != 1 ||
		f.count(`SELECT count(*) FROM contact_open_items`) != 1 || f.count(`SELECT count(*) FROM contact_profiles WHERE ai_summary <> ''`) != 0 {
		t.Fatal("the bad findings were kept or the good one was not")
	}
	for _, result := range []string{`{"a":"\u0000"}`, `{"a":1e400000}`, `{"a":[1` + strings.Repeat(",1", 25_000) + `]}`} {
		_, err := f.put(dmChat, f.begin(dmChat, false), func(m *appv1.PutChatAnalysisRequest) { m.ResultJson = result })
		var bad *invalidError
		if !errors.As(err, &bad) {
			t.Errorf("result %.20q...: %v", result, err)
		}
	}
}

// An item the owner closed is not found again by a later run.
func TestClosedItemIsNotFoundAgain(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.profile(f.peer)
	f.post(dmChat, f.peer, "hỏi", 0)
	find := func() {
		t.Helper()
		if _, err := f.put(dmChat, f.begin(dmChat, false), func(m *appv1.PutChatAnalysisRequest) {
			m.OpenItems = []*appv1.FoundOpenItem{{UserId: f.peer, Text: "Gửi báo cáo", Direction: appv1.OpenItemDirection_OPEN_ITEM_DIRECTION_OWNER_OWES}}
		}); err != nil {
			t.Fatal(err)
		}
	}
	find()
	items, err := f.svc.ListOpenItems(ctx, f.owner, 0, false)
	if err != nil || len(items) != 1 {
		t.Fatalf("items: %v, %v", items, err)
	}
	if _, err := f.svc.UpdateOpenItem(ctx, f.owner, &appv1.UpdateOpenItemRequest{Id: items[0].GetId(),
		Status: appv1.OpenItemStatus_OPEN_ITEM_STATUS_DISMISSED}); err != nil {
		t.Fatal(err)
	}
	find()
	if n := f.count(`SELECT count(*) FROM contact_open_items`); n != 1 {
		t.Fatalf("%d items after finding a dismissed one again", n)
	}
	f.exec(`UPDATE contact_open_items SET updated_at = now() - interval '31 days'`)
	find()
	if n := f.count(`SELECT count(*) FROM contact_open_items WHERE status = 'open'`); n != 1 {
		t.Fatalf("%d open items a month later", n)
	}
}

// An item put off after its reminder is reminded again, as a new message;
// saving it with the same due time is not a new reminder.
func TestItemPutOffIsRemindedAgain(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	r, n := f.newReminders(t)
	f.profile(f.peer)
	due := f.clock.Add(-time.Hour)
	id := f.item(f.peer, dmChat, "Gửi báo cáo", due, "open")
	// The chat drops a message whose random_id it has seen.
	seen := map[int64]bool{}
	remind := func(want int) {
		t.Helper()
		if err := r.RemindOverdue(ctx); err != nil {
			t.Fatal(err)
		}
		fresh := 0
		for _, m := range n.sent {
			if !seen[m.RandomID] {
				fresh++
			}
			seen[m.RandomID] = true
		}
		if n.take(); fresh != want {
			t.Fatalf("%d new messages, want %d", fresh, want)
		}
	}
	update := func(at int64) error {
		_, err := f.svc.UpdateOpenItem(ctx, f.owner, &appv1.UpdateOpenItemRequest{Id: id, DueAt: &at})
		return err
	}
	remind(1)
	if err := update(due.Unix()); err != nil {
		t.Fatal(err)
	}
	remind(0)
	if err := update(f.clock.Add(time.Hour).Unix()); err != nil {
		t.Fatal(err)
	}
	remind(0)
	f.clock = f.clock.Add(2 * time.Hour)
	remind(1)
	if err := update(1 << 45); err == nil {
		t.Fatal("a due time out of bounds was kept")
	}
}

// People of chats hidden from AI are not offered: a machine guesses the
// roles of those that are.
func TestCandidatesLeaveOutHiddenChats(t *testing.T) {
	f := newFixture(t)
	f.post(groupChat, f.mate, "tin", 0)
	f.hide(groupChat, true)
	if list, err := f.svc.ListContactCandidates(context.Background(), f.owner); err != nil || len(list) != 0 {
		t.Fatalf("candidates: %v, %v", list, err)
	}
}
