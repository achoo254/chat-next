package replyassist

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/namemarks"
)

// beginKnown begins a run of a machine that knows name marks.
func (f *fixture) beginKnown(chatID int64) *appv1.BeginChatAnalysisResponse {
	f.t.Helper()
	b, err := f.svc.BeginChatAnalysis(context.Background(), f.owner, Begin{MachineID: 1, ChatID: chatID, NameMarks: true})
	if err != nil {
		f.t.Fatal(err)
	}
	return b
}

// kinds begins a run of each kind: with marks, without them of a machine
// that knows them, and of an older machine.
func (f *fixture) kinds(chatID int64) map[string]*appv1.BeginChatAnalysisResponse {
	f.t.Helper()
	was := f.svc.nameMarks
	defer func() { f.svc.nameMarks = was }()
	out := map[string]*appv1.BeginChatAnalysisResponse{}
	f.svc.nameMarks = true
	out["marks"] = f.beginKnown(chatID)
	f.svc.nameMarks = false
	out["no marks"] = f.beginKnown(chatID)
	out["older machine"] = f.begin(chatID, false)
	return out
}

func mark(id int64) string { return fmt.Sprintf("{{u:%d}}", id) }

// keyed is a mark of run b.
func keyed(b *appv1.BeginChatAnalysisResponse, id int64) string {
	return fmt.Sprintf("{{u:%d:%s}}", id, b.GetNameMarksKey())
}

func personIDs(b *appv1.BeginChatAnalysisResponse) []int64 {
	var out []int64
	for _, p := range b.GetPeople() {
		out = append(out, p.GetUserId())
	}
	return out
}

func itemTexts(items []*appv1.OpenItem) []string {
	var out []string
	for _, it := range items {
		out = append(out, it.GetText())
	}
	slices.Sort(out)
	return out
}

func (f *fixture) get(chatID int64) *appv1.GetChatAnalysisResponse {
	f.t.Helper()
	got, err := f.svc.GetChatAnalysis(context.Background(), f.owner, chatID)
	if err != nil {
		f.t.Fatal(err)
	}
	return got
}

func (f *fixture) items() []*appv1.OpenItem {
	f.t.Helper()
	items, err := f.svc.ListOpenItems(context.Background(), f.owner, 0, true)
	if err != nil {
		f.t.Fatal(err)
	}
	return items
}

// refs are the people the AI fields of the peer's profile are known to name.
func (f *fixture) refs() []int64 {
	f.t.Helper()
	var out []int64
	if err := f.st.Pool().QueryRow(context.Background(), `SELECT ai_name_refs FROM contact_profiles WHERE user_id = $1`, f.peer).Scan(&out); err != nil {
		f.t.Fatal(err)
	}
	return out
}

func found1(text string, about int64) []*appv1.FoundOpenItem {
	return []*appv1.FoundOpenItem{{UserId: about, Text: text, Direction: appv1.OpenItemDirection_OPEN_ITEM_DIRECTION_OWNER_OWES}}
}

// Marks need a machine that knows them and the server to give them; what
// the run was given counts for its result, whatever the server does since.
func TestWhichRunsUseMarks(t *testing.T) {
	for _, known := range []bool{false, true} {
		for _, enabled := range []bool{false, true} {
			f := newFixture(t)
			f.svc.nameMarks = enabled
			f.profile(f.peer)
			f.post(dmChat, f.peer, "hỏi", 0)
			b, err := f.svc.BeginChatAnalysis(context.Background(), f.owner, Begin{MachineID: 1, ChatID: dmChat, NameMarks: known})
			if err != nil {
				t.Fatal(err)
			}
			marks := known && enabled
			if b.GetNameMarks() != marks || namemarks.ValidKey(b.GetNameMarksKey()) != marks || (b.GetNameMarksKey() != "") != marks || (len(b.GetPeople()) > 0) != known {
				t.Fatalf("known %v, enabled %v: %v", known, enabled, b)
			}
			f.svc.nameMarks = !enabled
			text := mark(f.peer)
			if marks {
				text = keyed(b, f.peer)
			}
			if _, err := f.put(dmChat, b, func(m *appv1.PutChatAnalysisRequest) {
				m.ResultJson = `{"intent":{"need":"` + text + `"}}`
				m.ProfileUpdates = []*appv1.ContactAIUpdate{{UserId: f.peer, AiSummary: text}}
				m.OpenItems = found1(text, f.peer)
			}); err != nil {
				t.Fatal(err)
			}
			want := text
			if marks {
				want = "peer"
			}
			got := f.get(dmChat)
			if need := got.GetAnalysis().GetResultJson(); need != `{"intent": {"need": "`+want+`"}}` && need != `{"intent":{"need":"`+want+`"}}` {
				t.Fatalf("known %v, enabled %v: the result is %s", known, enabled, need)
			}
			if got.GetProfiles()[0].GetAiSummary() != want || got.GetOpenItems()[0].GetText() != want {
				t.Fatalf("known %v, enabled %v: %v", known, enabled, got)
			}
			if f.contexts() != 0 {
				t.Fatal("what the run was handed is still there")
			}
		}
	}
}

// Everything the owner reads shows the name of now; what they never marked
// stays as it is.
func TestMarkedTextsShowTheNamesOfNow(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.svc.nameMarks = true
	f.profile(f.peer)
	f.profile(f.mate)
	f.post(groupChat, f.peer, "hỏi", 0)
	b := f.beginKnown(groupChat)
	text := keyed(b, f.mate) + " và " + keyed(b, f.owner) + ", " + keyed(b, f.stranger) + ", {{u:" + fmt.Sprint(f.mate) + "}}"
	if _, err := f.put(groupChat, b, func(m *appv1.PutChatAnalysisRequest) {
		m.ResultJson = `{"context":{"dm":"` + text + `"},"drafts":[{"text":"{{u:5}}"}]}`
		m.ProfileUpdates = []*appv1.ContactAIUpdate{{UserId: f.peer, AiSummary: text, AiTopics: []string{keyed(b, f.mate), "hợp đồng"}}}
		m.OpenItems = found1(text, f.peer)
	}); err != nil {
		t.Fatal(err)
	}
	broken := ", { {u:" + fmt.Sprint(f.mate) + "}}"
	check := func(name string) {
		t.Helper()
		want := name + " và bạn, người chưa rõ" + broken
		got := f.get(groupChat)
		p := f.peerProfile()
		for what, text := range map[string]string{"Get profile": got.GetProfiles()[0].GetAiSummary(), "List profile": p.GetAiSummary(),
			"Get item": got.GetOpenItems()[0].GetText(), "List item": f.items()[0].GetText()} {
			if text != want {
				t.Errorf("%s: %q, want %q", what, text, want)
			}
		}
		if result := got.GetAnalysis().GetResultJson(); !strings.Contains(result, want) || !strings.Contains(result, `"{{u:5}}"`) {
			t.Errorf("the result: %s", result)
		}
		if !slices.Equal(p.GetAiTopics(), []string{"hợp đồng"}) {
			t.Errorf("topics %q", p.GetAiTopics())
		}
	}
	check("mate")
	f.exec(`UPDATE contact_profiles SET display_name = 'Chị {{u:1}}' WHERE user_id = $1`, f.mate)
	check("Chị {{u:1}}")
	// Saving other fields, and closing the item, keeps the marks.
	p, err := f.svc.UpsertContactProfile(ctx, f.owner, &appv1.UpsertContactProfileRequest{UserId: f.peer,
		Role: appv1.ContactRole_CONTACT_ROLE_BOSS, AiSummary: new(f.peerProfile().GetAiSummary())})
	if err != nil || !strings.HasPrefix(p.GetAiSummary(), "Chị {{u:1}}") {
		t.Fatal(p, err)
	}
	it, err := f.svc.UpdateOpenItem(ctx, f.owner, &appv1.UpdateOpenItemRequest{Id: f.items()[0].GetId(), Text: new(f.items()[0].GetText()),
		Status: appv1.OpenItemStatus_OPEN_ITEM_STATUS_DONE})
	if err != nil || !strings.HasPrefix(it.GetText(), "Chị {{u:1}}") || it.GetClosedAt() == 0 {
		t.Fatal(it, err)
	}
	f.exec(`UPDATE contact_profiles SET display_name = 'Lan' WHERE user_id = $1`, f.mate)
	if f.peerProfile().GetAiSummary() != "Lan và bạn, người chưa rõ"+broken || !strings.HasPrefix(f.items()[0].GetText(), "Lan và bạn") {
		t.Fatalf("%q, %q", f.peerProfile().GetAiSummary(), f.items()[0].GetText())
	}
	if it, err = f.svc.UpdateOpenItem(ctx, f.owner, &appv1.UpdateOpenItemRequest{Id: it.GetId(), Status: appv1.OpenItemStatus_OPEN_ITEM_STATUS_OPEN}); err != nil || it.GetClosedAt() != 0 {
		t.Fatal(it, err)
	}
}

// A mark in a draft or a repository prompt refuses the result and ends its
// run; a key of another run is none.
func TestMarkInADraftRefusesTheResult(t *testing.T) {
	f := newFixture(t)
	f.svc.nameMarks = true
	f.profile(f.peer)
	f.post(dmChat, f.peer, "hỏi", 0)
	first, b := f.beginKnown(dmChat), f.beginKnown(dmChat)
	if first.GetNameMarksKey() == b.GetNameMarksKey() {
		t.Fatal("two runs have one key")
	}
	var inv *invalidError
	if _, err := f.put(dmChat, b, func(m *appv1.PutChatAnalysisRequest) {
		m.ResultJson = `{"drafts":[{"text":"chào ` + keyed(b, f.peer) + `"}]}`
	}); !errors.As(err, &inv) {
		t.Fatalf("a mark in a draft: %v", err)
	}
	if f.openRuns() != 1 || f.contexts() != 1 || f.count(`SELECT count(*) FROM chat_reply_analyses`) != 0 {
		t.Fatalf("%d runs, %d contexts", f.openRuns(), f.contexts())
	}
	if _, err := f.put(dmChat, first, func(m *appv1.PutChatAnalysisRequest) {
		m.ResultJson = `{"drafts":[{"text":"chào ` + keyed(b, f.peer) + `"}],"intent":{"need":"` + keyed(b, f.peer) + `"}}`
	}); err != nil {
		t.Fatal(err)
	}
	if got := f.get(dmChat).GetAnalysis().GetResultJson(); !strings.Contains(got, `chào `+keyed(b, f.peer)) || !strings.Contains(got, `"{ {u:`) {
		t.Fatalf("another run's key: %s", got)
	}
}

// A mark counts as the longest name, and a result is held to its size once
// its marks are stored. One text too long does not lose the others.
func TestBoundsOfMarkedTexts(t *testing.T) {
	f := newFixture(t)
	f.svc.nameMarks = true
	f.profile(f.peer)
	f.post(dmChat, f.peer, "hỏi", 0)
	b := f.beginKnown(dmChat)
	fits := strings.Repeat(keyed(b, f.peer), maxItemText/namemarks.NameMax)
	if _, err := f.put(dmChat, b, func(m *appv1.PutChatAnalysisRequest) {
		m.ProfileUpdates = []*appv1.ContactAIUpdate{{UserId: f.peer, AiSummary: strings.Repeat(keyed(b, f.peer), maxSummary/namemarks.NameMax+1)}}
		m.OpenItems = append(found1(fits+keyed(b, f.peer), f.peer), found1(fits, f.peer)...)
	}); err != nil {
		t.Fatal(err)
	}
	if got := f.items(); len(got) != 1 || f.peerProfile().GetAiSummary() != "" {
		t.Fatalf("%d items, summary %q", len(got), f.peerProfile().GetAiSummary())
	}
	b = f.beginKnown(dmChat)
	text := strings.Repeat("{{u:", (maxResultBytes-64)/4)
	if _, err := f.put(dmChat, b, func(m *appv1.PutChatAnalysisRequest) { m.ResultJson = `{"intent":{"need":"` + text + `"}}` }); err == nil || f.openRuns() != 0 {
		t.Fatalf("a result over its size once stored: %v", err)
	}
}

// Text that names someone the owner hides is withheld whole from every kind
// of run, in the same way, and from no one else; the card says which
// summaries, and nothing writes over them.
func TestTextNamingSomeoneHiddenIsWithheld(t *testing.T) {
	for _, marked := range []bool{false, true} {
		f := newFixture(t)
		f.profile(f.mate)
		work := f.tgAccount()
		f.chat(otherChat, "group", work, f.owner, f.mate)
		f.post(otherChat, f.mate, "hỏi peer nhé", 0)
		text := "chờ peer ký"
		if marked {
			text = "chờ " + mark(f.peer) + " ký"
		}
		refs := []int64{f.peer}
		if marked {
			refs = []int64{}
		}
		f.exec(`UPDATE contact_profiles SET ai_summary = $1, ai_topics = '{chủ đề}', ai_name_marks = $2, ai_name_refs = $3 WHERE user_id = $4`, text, marked, refs, f.mate)
		f.exec(`UPDATE contact_open_items SET text = $2, name_marks = $3, name_refs = $4 WHERE id = $1`,
			f.item(f.mate, otherChat, "x", time.Time{}, "open"), text, marked, refs)
		f.exec(`UPDATE contact_open_items SET text = $2 || '!', name_marks = $3, name_refs = $4, closed_at = now() WHERE id = $1`,
			f.item(f.mate, otherChat, "x", time.Time{}, "done"), text, marked, refs)
		f.item(f.mate, otherChat, "việc khác", time.Time{}, "open")

		for kind, b := range f.kinds(otherChat) {
			want := "chờ peer ký"
			if kind == "marks" && marked {
				want = "chờ " + keyed(b, f.peer) + " ký"
			}
			p := b.GetProfiles()[0]
			if p.GetAiSummary() != want || len(p.GetAiTopics()) != 1 || !slices.Equal(itemTexts(b.GetOpenItems()), []string{want, "việc khác"}) {
				t.Fatalf("marked %v, %s, shown: %v", marked, kind, b)
			}
			if closed := b.GetClosedItems(); len(closed) != map[string]int{"marks": 1, "no marks": 1}[kind] {
				t.Fatalf("marked %v, %s: closed items %v", marked, kind, closed)
			}
		}
		if got := f.get(otherChat); len(got.GetWithheldSummaryUserIds()) != 0 {
			t.Fatalf("withheld %v", got.GetWithheldSummaryUserIds())
		}

		f.member(dmChat, f.owner, "hidden_from_ai = true")
		for kind, b := range f.kinds(otherChat) {
			p := b.GetProfiles()[0]
			if p.GetAiSummary() != "" || len(p.GetAiTopics()) != 0 || !slices.Equal(itemTexts(b.GetOpenItems()), []string{"việc khác"}) ||
				len(b.GetClosedItems()) != 0 || slices.Contains(personIDs(b), f.peer) {
				t.Fatalf("marked %v, %s, hidden: %v", marked, kind, b)
			}
			if f.count(`SELECT count(*) FROM reply_run_contexts WHERE run_id = $1 AND $2 = ANY(people || ref_people)`, b.GetRunId(), f.peer) != 0 {
				t.Fatalf("marked %v, %s: the hidden person was handed", marked, kind)
			}
			if _, err := f.put(otherChat, b, func(m *appv1.PutChatAnalysisRequest) {
				m.ProfileUpdates = []*appv1.ContactAIUpdate{{UserId: f.mate, AiSummary: "đè"}}
			}); err != nil {
				t.Fatal(err)
			}
		}
		got := f.get(otherChat)
		if !slices.Equal(got.GetWithheldSummaryUserIds(), []int64{f.mate}) || got.GetProfiles()[0].GetAiSummary() != "chờ peer ký" || len(got.GetOpenItems()) != 2 {
			t.Fatalf("marked %v: the owner reads %v", marked, got)
		}
		// In a chat with that person, AI knows them anyway.
		if b := f.begin(groupChat, false); b.GetProfiles()[0].GetAiSummary() != "chờ peer ký" {
			t.Fatalf("marked %v: in a chat with them: %v", marked, b.GetProfiles())
		}
		f.member(dmChat, f.owner, "hidden_from_ai = false")
		if b := f.begin(otherChat, false); b.GetProfiles()[0].GetAiSummary() != "chờ peer ký" || len(b.GetOpenItems()) != 2 {
			t.Fatalf("marked %v: shown again: %v", marked, b)
		}
	}
}

// An edit of the owner loses the mark, never who the text names; emptying
// both AI fields does, and so does saving them empty.
func TestOwnersEditKeepsWhoItNames(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.profile(f.peer)
	stored := func() { // as a run with marks left it
		f.exec(`UPDATE contact_profiles SET ai_summary = $1, ai_topics = '{a}', ai_name_marks = true, ai_name_refs = $2`, "chờ "+mark(f.mate), []int64{f.zalo})
	}
	save := func(expected *int64, edit func(*appv1.UpsertContactProfileRequest)) error {
		m := &appv1.UpsertContactProfileRequest{UserId: f.peer, Role: appv1.ContactRole_CONTACT_ROLE_BOSS, ExpectedRevision: expected}
		edit(m)
		_, err := f.svc.UpsertContactProfile(ctx, f.owner, m)
		return err
	}
	revision := func() *int64 { return f.peerProfile().Revision }

	stored()
	if err := save(revision(), func(m *appv1.UpsertContactProfileRequest) { m.AiSummary = new("chờ mate ký") }); err != nil {
		t.Fatal(err)
	}
	if got := f.peerProfile().GetAiSummary(); got != "chờ mate ký" || !slices.Equal(f.refs(), union([]int64{f.mate, f.zalo})) {
		t.Fatalf("%q names %v", got, f.refs())
	}
	if err := save(revision(), func(m *appv1.UpsertContactProfileRequest) { m.AiTopics = &appv1.ContactTopics{Topics: []string{"b"}} }); err != nil || len(f.refs()) != 2 {
		t.Fatalf("after editing the topics: %v, %v", f.refs(), err)
	}
	if err := save(revision(), func(m *appv1.UpsertContactProfileRequest) { m.AiSummary = new("") }); err != nil || len(f.refs()) != 2 {
		t.Fatalf("the topics are still there: %v, %v", f.refs(), err)
	}
	if err := save(revision(), func(m *appv1.UpsertContactProfileRequest) { m.AiTopics = &appv1.ContactTopics{} }); err != nil || len(f.refs()) != 0 {
		t.Fatalf("both emptied: %v, %v", f.refs(), err)
	}
	f.exec(`UPDATE contact_profiles SET ai_name_refs = '{7}'`) // left by the previous binary
	if err := save(nil, func(*appv1.UpsertContactProfileRequest) {}); err != nil || len(f.refs()) != 0 {
		t.Fatalf("saved empty: %v, %v", f.refs(), err)
	}

	// An older app sends the summary it was shown with every save.
	stored()
	if err := save(nil, func(m *appv1.UpsertContactProfileRequest) { m.AiSummary = new("chờ mate") }); err != nil {
		t.Fatal(err)
	}
	f.exec(`UPDATE users SET name = 'Lan' WHERE id = $1`, f.mate)
	if got := f.peerProfile().GetAiSummary(); got != "chờ Lan" {
		t.Fatalf("the mark is gone: %q", got)
	}
	before := *revision()
	if err := save(nil, func(m *appv1.UpsertContactProfileRequest) { m.AiSummary = new("chờ mate") }); !errors.Is(err, ErrProfileChanged) || *revision() != before {
		t.Fatalf("an older app with an older name: %v", err)
	}

	id := f.item(f.peer, dmChat, "x", time.Time{}, "open")
	f.exec(`UPDATE contact_open_items SET text = $1, name_marks = true`, "gửi "+mark(f.mate))
	if it, err := f.svc.UpdateOpenItem(ctx, f.owner, &appv1.UpdateOpenItemRequest{Id: id, Text: new("gửi Lan hợp đồng")}); err != nil || it.GetText() != "gửi Lan hợp đồng" {
		t.Fatal(it, err)
	}
	if f.count(`SELECT count(*) FROM contact_open_items WHERE NOT name_marks AND name_refs = ARRAY[$1::bigint]`, f.mate) != 1 {
		t.Fatal("the item no longer says who it names")
	}
}

// Runs without marks, and edits of them, still know whom their texts name:
// those whose names the run was handed, and those named by the texts it may
// have copied from, who still are no one its marks may stand for.
func TestRunsKnowWhomTheirTextsName(t *testing.T) {
	for _, kind := range []string{"marks", "no marks", "older machine"} {
		t.Run(kind, func(t *testing.T) {
			f := newFixture(t)
			f.profile(f.peer)
			minh, other := f.user("Minh"), f.user("Minh Anh")
			f.exec(`INSERT INTO chat_members (chat_id, user_id) VALUES ($1, $2), ($1, $3)`, groupChat, minh, other)
			// The summary names two people who are not in the private chat.
			f.exec(`UPDATE contact_profiles SET ai_summary = 'chờ Minh, Minh Anh', ai_name_refs = $1`, union([]int64{minh, other}))
			f.post(dmChat, f.peer, "hỏi", 0)
			b := f.kinds(dmChat)[kind]
			if slices.Contains(personIDs(b), minh) {
				t.Fatalf("handed as a person: %v", b.GetPeople())
			}
			text := "gửi Minh Anh hợp đồng, peer"
			if kind == "marks" {
				text += keyed(b, minh)
			}
			if _, err := f.put(dmChat, b, func(m *appv1.PutChatAnalysisRequest) { m.OpenItems = found1(text, f.peer) }); err != nil {
				t.Fatal(err)
			}
			if got := f.items()[0].GetText(); kind == "marks" && got != "gửi Minh Anh hợp đồng, peerngười chưa rõ" {
				t.Fatalf("a mark of someone only named: %q", got)
			}
			var refs []int64
			if err := f.st.Pool().QueryRow(context.Background(), `SELECT name_refs FROM contact_open_items`).Scan(&refs); err != nil {
				t.Fatal(err)
			}
			want := union([]int64{other, f.peer})
			if kind == "marks" {
				want = []int64{other} // "peer" runs on into another word
			}
			if !slices.Equal(refs, want) {
				t.Fatalf("names %v, want %v", refs, want)
			}
		})
	}
}

// A summary keeps whom it named, whatever a later run writes; the first
// text of an empty profile starts anew.
func TestSummaryKeepsWhoItNamed(t *testing.T) {
	f := newFixture(t)
	f.profile(f.peer)
	f.profile(f.mate)
	f.post(groupChat, f.peer, "hỏi", 0)
	f.exec(`UPDATE contact_profiles SET ai_name_refs = '{7}' WHERE user_id = $1`, f.peer) // of no text
	for _, step := range []struct {
		summary string
		want    []int64
	}{{"chờ mate", []int64{f.mate}}, {"không nhắc ai", []int64{f.mate}}, {"peer đã xong", union([]int64{f.mate, f.peer})}} {
		if _, err := f.put(groupChat, f.begin(groupChat, false), func(m *appv1.PutChatAnalysisRequest) {
			m.ProfileUpdates = []*appv1.ContactAIUpdate{{UserId: f.peer, AiSummary: step.summary}}
		}); err != nil {
			t.Fatal(err)
		}
		if got := f.refs(); f.peerProfile().GetAiSummary() != step.summary || !slices.Equal(got, step.want) {
			t.Fatalf("%q names %v, want %v", f.peerProfile().GetAiSummary(), got, step.want)
		}
	}
	// Refs of emptied fields withhold nothing.
	f.exec(`UPDATE contact_profiles SET ai_summary = '', ai_name_refs = '{7}' WHERE user_id = $1`, f.peer)
	if _, err := f.put(groupChat, f.begin(groupChat, false), func(m *appv1.PutChatAnalysisRequest) {
		m.ProfileUpdates = []*appv1.ContactAIUpdate{{UserId: f.peer, AiTopics: []string{"hỏi mate"}}}
	}); err != nil || !slices.Equal(f.refs(), []int64{f.mate}) {
		t.Fatalf("%v, %v", f.refs(), err)
	}
}

// A run of the previous binary has none of the names; its result is stored.
func TestRunBegunByThePreviousBinaryKnowsItsProfiles(t *testing.T) {
	f := newFixture(t)
	f.profile(f.peer)
	f.post(dmChat, f.peer, "hỏi", 0)
	b := f.begin(dmChat, false)
	f.exec(`UPDATE reply_run_contexts SET name_marks = DEFAULT, name_marks_key = DEFAULT, people = DEFAULT, ref_people = DEFAULT, sent_items = DEFAULT`)
	if _, err := f.put(dmChat, b, learnt(f, "peer hỏi", "việc")); err != nil {
		t.Fatal(err)
	}
	if p := f.peerProfile(); p.GetAiSummary() != "peer hỏi" || p.GetOpenItemCount() != 1 || !slices.Equal(f.refs(), []int64{f.peer}) {
		t.Fatalf("%v names %v", p, f.refs())
	}
}

// Nothing an owner writes or a stored mark holds tells them the name of
// someone else's person.
func TestNoTextTellsAnotherOwnersNames(t *testing.T) {
	f := newFixture(t)
	secret := f.user("Tên bí mật")
	f.profile(f.peer)
	f.exec(`UPDATE contact_profiles SET ai_summary = $1, notes = $1, ai_name_marks = true`, mark(secret))
	f.item(f.peer, dmChat, "x", time.Time{}, "open")
	f.exec(`UPDATE contact_open_items SET text = $1, name_marks = true`, mark(secret))
	f.post(dmChat, f.peer, "hỏi "+mark(secret), 0)
	f.exec(`INSERT INTO chat_reply_analyses (owner_id, chat_id, through_seq, deep, model, machine_id, result, duration_ms, name_marks)
		VALUES ($1, $2, 1, false, 'sonnet', 1, jsonb_build_object('intent', jsonb_build_object('need', $3::text)), 1, true)`, f.owner, dmChat, mark(secret))
	all := fmt.Sprint(f.get(dmChat), f.peerProfile(), f.items(), f.kinds(dmChat))
	if strings.Contains(all, "bí mật") || !strings.Contains(all, namemarks.Unknown) {
		t.Fatal(all)
	}
}

// The same item is added once, whoever was renamed and however each text
// marks its people, unless it is due at least a day later.
func TestFoundItemsThatRepeat(t *testing.T) {
	day := 24 * time.Hour
	due := time.Date(2026, 12, 1, 8, 0, 0, 0, time.UTC)
	for name, c := range map[string]struct {
		known, found   time.Time
		marks, marked  bool // the run, the item there
		status         string
		change         func(f *fixture)
		copied, stored bool // as the run was handed it; the item is added
	}{
		"same text":                        {status: "open"},
		"closed":                           {status: "done"},
		"due the same":                     {known: due, found: due, status: "open"},
		"due the same day without a time":  {known: due, found: due.Truncate(day), status: "open"},
		"due less than a day later":        {known: due, found: due.Add(day - time.Second), status: "open"},
		"due a day later":                  {known: due, found: due.Add(day), status: "open", stored: true},
		"due a day later, closed":          {known: due, found: due.Add(day), status: "done", stored: true},
		"put off since its message":        {known: due.Add(9 * day), found: due, status: "open"},
		"only one is due":                  {known: due, status: "open"},
		"marks in both":                    {marks: true, marked: true, status: "open"},
		"marks in the run":                 {marks: true, status: "open"},
		"marks in the item":                {marked: true, status: "done"},
		"marks in both, due later":         {marks: true, marked: true, known: due, found: due.Add(day), status: "open", stored: true},
		"marks in the item, due later":     {marked: true, known: due, found: due.Add(day), status: "open", stored: true},
		"marks in the item, another's too": {marked: true, status: "done", stored: true, change: func(f *fixture) { f.exec(`UPDATE users SET name = 'mate' WHERE id = $1`, f.zalo) }},
		"copied, renamed since": {marked: true, status: "open", copied: true,
			change: func(f *fixture) { f.exec(`UPDATE users SET name = 'Lan' WHERE id = $1`, f.mate) }},
		"copied, renamed since, due later": {marked: true, status: "open", copied: true, known: due, found: due.Add(day), stored: true,
			change: func(f *fixture) { f.exec(`UPDATE users SET name = 'Lan' WHERE id = $1`, f.mate) }},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.profile(f.peer)
			f.profile(f.mate)
			f.post(groupChat, f.mate, "hỏi", 0)
			id := f.item(f.peer, groupChat, "gửi mate hợp đồng", c.known, c.status)
			if c.marked {
				f.exec(`UPDATE contact_open_items SET text = $2, name_marks = true WHERE id = $1`, id, "gửi "+mark(f.mate)+" hợp đồng")
			}
			f.svc.nameMarks = c.marks
			b := f.beginKnown(groupChat)
			text := "gửi mate hợp đồng"
			if c.marks {
				text = "gửi " + keyed(b, f.mate) + " hợp đồng"
			}
			if c.copied {
				text = "gửi  mate\nhợp đồng" // white space does not tell them apart
				if got := b.GetOpenItems()[0].GetText(); got != "gửi mate hợp đồng" {
					t.Fatalf("handed %q", got)
				}
			}
			if c.change != nil {
				c.change(f)
			}
			if _, err := f.put(groupChat, b, func(m *appv1.PutChatAnalysisRequest) {
				m.OpenItems = found1(text, f.peer)
				if !c.found.IsZero() {
					m.OpenItems[0].DueAt = c.found.Unix()
				}
			}); err != nil {
				t.Fatal(err)
			}
			if got := f.count(`SELECT count(*) FROM contact_open_items`); (got == 2) != c.stored {
				t.Fatalf("%d items", got)
			}
			if f.count(`SELECT count(*) FROM contact_open_items WHERE id = $1 AND status = $2`, id, c.status) != 1 {
				t.Fatal("the item there changed")
			}
		})
	}
}

// Two people of one name stay apart when both are marked, and a text that
// only looks marked, handed and copied, is still known.
func TestItemsOfNamesakesAndLookalikes(t *testing.T) {
	f := newFixture(t)
	f.svc.nameMarks = true
	f.profile(f.peer)
	f.profile(f.mate)
	f.exec(`UPDATE contact_profiles SET display_name = 'Minh'`)
	f.post(groupChat, f.mate, "hỏi", 0)
	lookalike := "gửi {{u:5}} nhé"
	f.item(f.peer, groupChat, lookalike, time.Time{}, "open")
	b := f.beginKnown(groupChat)
	if _, err := f.put(groupChat, b, func(m *appv1.PutChatAnalysisRequest) {
		m.OpenItems = slices.Concat(found1("gửi "+keyed(b, f.mate), f.peer), found1("gửi "+keyed(b, f.peer), f.peer), found1(lookalike, f.peer))
	}); err != nil {
		t.Fatal(err)
	}
	if got := itemTexts(f.items()); !slices.Equal(got, []string{"gửi Minh", "gửi Minh", lookalike}) {
		t.Fatalf("%q", got)
	}
}

// An item closed earlier is not added again, also past the closed items a
// run is handed, which are the newest of its own people.
func TestClosedItemsOfARun(t *testing.T) {
	f := newFixture(t)
	f.profile(f.peer)
	f.profile(f.mate)
	f.post(dmChat, f.peer, "hỏi", 0)
	f.exec(`INSERT INTO contact_open_items (owner_id, profile_user_id, chat_id, text, direction, status, closed_at)
		SELECT $1, $2, $3, 'việc ' || g, 'owner_owes', 'done', now() - make_interval(mins => g) FROM generate_series(1, 31) g`, f.owner, f.peer, dmChat)
	f.item(f.peer, dmChat, "đóng từ trước", time.Time{}, "done")
	f.exec(`UPDATE contact_open_items SET closed_at = now() - interval '31 days' WHERE id = $1`, f.item(f.peer, dmChat, "đóng đã lâu", time.Time{}, "done"))
	f.exec(`UPDATE contact_open_items SET closed_at = now() WHERE id = $1`, f.item(f.mate, groupChat, "của người ngoài chat", time.Time{}, "done"))
	b := f.beginKnown(dmChat)
	closed := b.GetClosedItems()
	if len(closed) != maxClosedItems || closed[0].GetText() != "việc 1" || closed[29].GetText() != "việc 30" || closed[0].GetClosedAt() == 0 {
		t.Fatalf("%d closed items: %v", len(closed), closed)
	}
	if _, err := f.put(dmChat, b, func(m *appv1.PutChatAnalysisRequest) { m.OpenItems = found1("việc 31", f.peer) }); err != nil {
		t.Fatal(err)
	}
	if f.count(`SELECT count(*) FROM contact_open_items WHERE text = 'việc 31'`) != 1 {
		t.Fatal("the closed item was added again")
	}
}

// Items found before the owner cleared the history are not handed to AI,
// nor are those from before the server kept when they were found.
func TestItemsOfAClearedHistoryAreNotHanded(t *testing.T) {
	f := newFixture(t)
	f.profile(f.peer)
	f.post(dmChat, f.peer, "hỏi", 0)
	if _, err := f.put(dmChat, f.begin(dmChat, false), func(m *appv1.PutChatAnalysisRequest) { m.OpenItems = found1("trước", f.peer) }); err != nil {
		t.Fatal(err)
	}
	f.item(f.peer, dmChat, "cũ", time.Time{}, "open")
	f.exec(`UPDATE contact_open_items SET closed_at = now() WHERE id = $1`, f.item(f.peer, dmChat, "đã đóng", time.Time{}, "done"))
	if b := f.beginKnown(dmChat); len(b.GetOpenItems()) != 2 || len(b.GetClosedItems()) != 1 {
		t.Fatalf("before: %v", b)
	}
	f.member(dmChat, f.owner, "visible_from_seq = 2")
	f.post(dmChat, f.peer, "hỏi nữa", 0)
	if _, err := f.put(dmChat, f.begin(dmChat, false), func(m *appv1.PutChatAnalysisRequest) { m.OpenItems = found1("sau", f.peer) }); err != nil {
		t.Fatal(err)
	}
	f.chat(otherChat, "group", f.tgAccount(), f.owner, f.peer)
	for _, chatID := range []int64{dmChat, otherChat} {
		for kind, b := range f.kinds(chatID) {
			if !slices.Equal(itemTexts(b.GetOpenItems()), []string{"sau"}) || len(b.GetClosedItems()) != 0 {
				t.Fatalf("%s, chat %d: %v, %v", kind, chatID, b.GetOpenItems(), b.GetClosedItems())
			}
		}
	}
	if len(f.get(dmChat).GetOpenItems()) != 3 {
		t.Fatal("the owner no longer sees them")
	}
}

// Whom a run may name: the people of the chat, its senders, and those its
// messages clearly name, whom the owner shares another open chat with and
// still sees a message of there.
func TestPeopleOfARun(t *testing.T) {
	f := newFixture(t)
	outside := f.user("Trang")
	f.profile(f.mate)
	f.exec(`INSERT INTO contact_profiles (owner_id, user_id, app, role, display_name, address_form, notes) VALUES ($1, $2, 'telegram', 'colleague', 'Chị Trang', 'chị Trang', 'ghi chú')`, f.owner, outside)
	f.exec(`INSERT INTO chat_members (chat_id, user_id) VALUES ($1, $2)`, groupChat, outside)
	f.post(groupChat, outside, "chào", 0)
	f.chat(otherChat, "group", f.tgAccount(), f.owner, f.mate, f.peer)
	f.post(otherChat, f.peer, "Trang web lỗi", 0)
	has := func(what string, want bool) {
		t.Helper()
		for kind, b := range f.kinds(otherChat) {
			i := slices.IndexFunc(b.GetPeople(), func(p *appv1.AnalysisPerson) bool { return p.GetUserId() == outside })
			if (i >= 0) != (want && kind != "older machine") {
				t.Fatalf("%s, %s: %v", what, kind, b.GetPeople())
			}
			if i >= 0 && (b.GetPeople()[i].GetName() != "Chị Trang" || b.GetPeople()[i].GetInChat()) {
				t.Fatalf("%s, %s: %v", what, kind, b.GetPeople()[i])
			}
			if text := fmt.Sprint(b); strings.Contains(text, "ghi chú") || strings.Contains(text, "chị Trang") {
				t.Fatalf("%s, %s: more than the name of someone outside: %s", what, kind, text)
			}
			if slices.Contains(personIDs(b), f.owner) {
				t.Fatalf("the owner is one of %v", b.GetPeople())
			}
		}
	}
	has("only a word", false)
	f.post(otherChat, f.mate, "hỏi Trang nhé", 0)
	has("named", true)
	for _, step := range []struct {
		what       string
		set, reset func()
	}{
		{"left the shared chat", func() { f.member(groupChat, outside, "left_at = now()") }, func() { f.member(groupChat, outside, "left_at = NULL") }},
		{"shared chat hidden", func() { f.member(groupChat, f.owner, "hidden_from_ai = true") }, func() { f.member(groupChat, f.owner, "hidden_from_ai = false") }},
		{"history cleared", func() { f.member(groupChat, f.owner, "visible_from_seq = 2") }, func() { f.member(groupChat, f.owner, "visible_from_seq = 0") }},
		{"their message hidden", func() {
			f.exec(`INSERT INTO user_hidden_messages (user_id, chat_id, seq) VALUES ($1, $2, 1)`, f.owner, groupChat)
		},
			func() { f.exec(`DELETE FROM user_hidden_messages`) }},
		{"their message long ago", func() { f.exec(`UPDATE chats SET last_seq = 2001 WHERE id = $1`, groupChat) },
			func() { f.exec(`UPDATE chats SET last_seq = 1 WHERE id = $1`, groupChat) }},
		{"their message removed", func() { f.exec(`UPDATE messages SET deleted_at = now() WHERE chat_id = $1`, groupChat) },
			func() { f.exec(`UPDATE messages SET deleted_at = NULL WHERE chat_id = $1`, groupChat) }},
		{"someone in the chat has the name", func() { f.exec(`UPDATE users SET name = 'TRANG kho' WHERE id = $1`, f.peer) },
			func() { f.exec(`UPDATE users SET name = 'peer' WHERE id = $1`, f.peer) }},
		{"the message naming them removed", func() { f.exec(`UPDATE messages SET deleted_at = now() WHERE chat_id = $1 AND seq = 2`, otherChat) },
			func() { f.exec(`UPDATE messages SET deleted_at = NULL WHERE chat_id = $1`, otherChat) }},
	} {
		step.set()
		has(step.what, false)
		step.reset()
	}
	has("all as before", true)

	b := f.beginKnown(otherChat)
	if ids := personIDs(b); !slices.Contains(ids, f.peer) || !slices.Contains(ids, f.mate) || slices.ContainsFunc(b.GetPeople(), func(p *appv1.AnalysisPerson) bool { return p.GetUserId() != outside && !p.GetInChat() }) {
		t.Fatalf("senders and profiles of the chat: %v", b.GetPeople())
	}
	// A sender who left: still in groupChat, where they never wrote.
	f.member(otherChat, f.peer, "left_at = now()")
	if slices.Contains(personIDs(f.beginKnown(otherChat)), f.peer) {
		t.Fatal("a sender who left, of whom nothing else is seen")
	}
	f.post(groupChat, f.peer, "chào", 0)
	if !slices.Contains(personIDs(f.beginKnown(otherChat)), f.peer) {
		t.Fatal("a sender who left, seen in another chat")
	}
}

// A chat of very many members adds no one, and its run still begins fast,
// also with the most profiles and long histories.
func TestBeginInAVeryLargeChat(t *testing.T) {
	f := newFixture(t)
	f.chat(otherChat, "group", f.tgAccount(), f.owner, f.mate)
	f.exec(`INSERT INTO users (id, tenant_id, idp_sub, username, name) SELECT 1000000 + g, $1, 'many_' || g, 'many_' || g, 'Người Số ' || g FROM generate_series(1, 20000) g`, tenant)
	f.exec(`INSERT INTO chat_members (chat_id, user_id) SELECT $1, 1000000 + g FROM generate_series(501, 20000) g`, otherChat)
	f.exec(`INSERT INTO chat_members (chat_id, user_id) SELECT $1, 1000000 + g FROM generate_series(1, 500) g`, groupChat)
	f.exec(`INSERT INTO contact_profiles (owner_id, user_id, app, role, display_name)
		SELECT $1, 1000000 + g, 'telegram', 'colleague', 'Khách Hàng ' || chr(64 + (g - 1) / 26 + 1) || chr(65 + (g - 1) % 26) FROM generate_series(1, 500) g`, f.owner)
	f.exec(`INSERT INTO messages (chat_id, seq, id, from_id, text) SELECT $1, g, 5000000 + g, $2, 'x' FROM generate_series(1, 50000) g`, groupChat, f.mate)
	f.exec(`UPDATE chats SET last_seq = 50000 WHERE id = $1`, groupChat)
	text := ""
	for g := range 60 {
		text += fmt.Sprintf("hỏi Khách Hàng %c%c, ", 'A'+g/26, 'A'+g%26)
	}
	for range 60 {
		f.post(otherChat, f.mate, text, 0)
	}
	f.exec(`ANALYZE`)
	began := time.Now()
	b := f.beginKnown(otherChat)
	took := time.Since(began)
	t.Logf("began in %v", took)
	if took > 2*time.Second {
		t.Errorf("began in %v", took)
	}
	if ids := personIDs(b); !slices.Equal(ids, []int64{f.mate}) {
		t.Fatalf("%v", ids)
	}
	// With few members every name is checked; none of them wrote.
	f.exec(`DELETE FROM chat_members WHERE chat_id = $1 AND user_id > 1000600`, otherChat)
	began = time.Now()
	b = f.beginKnown(otherChat)
	took = time.Since(began)
	t.Logf("began in %v with every name checked", took)
	if ids := personIDs(b); took > 2*time.Second || !slices.Equal(ids, []int64{f.mate}) {
		t.Fatalf("%v in %v", ids, took)
	}
}

// beginDuring begins a run of chatID and runs change after it read the
// profiles and items, before it reads whom AI may be told of.
func (f *fixture) beginDuring(chatID int64, change func()) *appv1.BeginChatAnalysisResponse {
	f.t.Helper()
	hold := f.tx()
	f.in(hold, `LOCK TABLE users IN ACCESS EXCLUSIVE MODE`)
	var b *appv1.BeginChatAnalysisResponse
	done := async(func() (err error) {
		b, err = f.svc.BeginChatAnalysis(context.Background(), f.owner, Begin{MachineID: 1, ChatID: chatID})
		return err
	})
	f.waitBlocked(1)
	change()
	if err := hold.Rollback(context.Background()); err != nil {
		f.t.Fatal(err)
	}
	finished(f.t, "the run's beginning", done)
	return b
}

// A profile removed while a run begins takes with it what says its AI
// fields are hidden: they are withheld all the same. So is what names
// someone whose chat is hidden then.
func TestHidingWhileARunReadsItsTexts(t *testing.T) {
	hidden := map[string]func(f *fixture){
		"its source was deleted hidden": func(f *fixture) { f.exec(`UPDATE contact_profiles SET ai_withheld = true`) },
		"its source is hidden": func(f *fixture) {
			f.exec(`UPDATE contact_profiles SET ai_source_chats = ARRAY[$1::bigint]`, groupChat)
			f.member(groupChat, f.owner, "hidden_from_ai = true")
		},
	}
	for name, hide := range hidden {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.profile(f.peer)
			f.post(dmChat, f.peer, "hỏi", 0)
			f.exec(`UPDATE contact_profiles SET ai_summary = 'bí mật', ai_topics = '{bí mật}'`)
			hide(f)
			b := f.beginDuring(dmChat, func() {
				if err := f.svc.DeleteContactProfile(context.Background(), f.owner, f.peer); err != nil {
					t.Fatal(err)
				}
			})
			if text := fmt.Sprint(b); strings.Contains(text, "bí mật") {
				t.Fatal(text)
			}
		})
	}
	t.Run("who it names is hidden", func(t *testing.T) {
		f := newFixture(t)
		f.profile(f.mate)
		f.chat(otherChat, "group", f.tgAccount(), f.owner, f.mate)
		f.exec(`UPDATE contact_profiles SET ai_summary = 'bí mật', ai_name_refs = ARRAY[$1::bigint]`, f.peer)
		f.exec(`UPDATE contact_open_items SET name_refs = ARRAY[$2::bigint] WHERE id = $1`, f.item(f.mate, otherChat, "bí mật", time.Time{}, "open"), f.peer)
		b := f.beginDuring(otherChat, func() { f.member(dmChat, f.owner, "hidden_from_ai = true") })
		if text := fmt.Sprint(b); strings.Contains(text, "bí mật") {
			t.Fatal(text)
		}
	})
}

// What an emptied profile named says nothing of what the owner writes next.
func TestOwnersFirstTextOfAnEmptyProfileStartsAnew(t *testing.T) {
	f := newFixture(t)
	f.profile(f.mate)
	f.chat(otherChat, "group", f.tgAccount(), f.owner, f.mate)
	f.member(dmChat, f.owner, "hidden_from_ai = true")
	// As the previous binary leaves them once emptied.
	f.exec(`UPDATE contact_profiles SET ai_name_marks = true, ai_name_refs = ARRAY[$1::bigint]`, f.peer)
	if _, err := f.svc.UpsertContactProfile(context.Background(), f.owner, &appv1.UpsertContactProfileRequest{UserId: f.mate,
		Role: appv1.ContactRole_CONTACT_ROLE_BOSS, AiSummary: new("chữ mới")}); err != nil {
		t.Fatal(err)
	}
	if got := f.get(otherChat).GetWithheldSummaryUserIds(); len(got) != 0 || f.begin(otherChat, false).GetProfiles()[0].GetAiSummary() != "chữ mới" {
		t.Fatalf("withheld %v", got)
	}
}

// Someone whose private chat is hidden is not told of for being named, or
// for having written before they left, though a shared chat is shown.
func TestHiddenPersonIsNotChosen(t *testing.T) {
	f := newFixture(t)
	f.profile(f.peer)
	f.exec(`UPDATE contact_profiles SET display_name = 'Trang'`)
	f.post(groupChat, f.peer, "chào", 0)
	f.chat(otherChat, "group", f.tgAccount(), f.owner, f.mate, f.peer)
	f.post(otherChat, f.peer, "chào", 0)
	f.member(otherChat, f.peer, "left_at = now()")
	chosen := func() bool { return slices.Contains(personIDs(f.beginKnown(otherChat)), f.peer) }
	if !chosen() {
		t.Fatal("a sender who left, seen in another chat")
	}
	f.member(dmChat, f.owner, "hidden_from_ai = true")
	if chosen() {
		t.Fatal("a sender who left and is hidden")
	}
	f.exec(`UPDATE messages SET from_id = $1 WHERE chat_id = $2`, f.mate, otherChat)
	f.post(otherChat, f.mate, "hỏi Trang nhé", 0)
	if chosen() {
		t.Fatal("someone named who is hidden")
	}
	f.member(dmChat, f.owner, "hidden_from_ai = false")
	if !chosen() {
		t.Fatal("named, and shown")
	}
}

// A source of the AI fields, other than the chat analysed, that is hidden
// during the run keeps them from being written over.
func TestSourceHiddenDuringTheRunKeepsTheSummary(t *testing.T) {
	f := newFixture(t)
	f.profile(f.peer)
	f.post(dmChat, f.peer, "hỏi", 0)
	f.exec(`UPDATE contact_profiles SET ai_summary = 'của nhóm', ai_source_chats = ARRAY[$1::bigint]`, groupChat)
	b := f.begin(dmChat, false)
	if b.GetProfiles()[0].GetAiSummary() != "của nhóm" {
		t.Fatal(b.GetProfiles())
	}
	f.member(groupChat, f.owner, "hidden_from_ai = true")
	if _, err := f.put(dmChat, b, learnt(f, "đè", "việc")); err != nil {
		t.Fatal(err)
	}
	if p := f.peerProfile(); p.GetAiSummary() != "của nhóm" || p.GetOpenItemCount() != 1 {
		t.Fatal(p)
	}
}

// A run that only learns topics leaves the summary marked as it is.
func TestTopicsAloneKeepTheSummarysMarks(t *testing.T) {
	for _, marked := range []bool{false, true} {
		f := newFixture(t)
		f.profile(f.peer)
		f.profile(f.mate)
		f.post(groupChat, f.peer, "hỏi", 0)
		f.exec(`UPDATE contact_profiles SET ai_summary = $1, ai_name_marks = $2 WHERE user_id = $3`, mark(f.mate), marked, f.peer)
		f.svc.nameMarks = !marked
		if _, err := f.put(groupChat, f.beginKnown(groupChat), func(m *appv1.PutChatAnalysisRequest) {
			m.ProfileUpdates = []*appv1.ContactAIUpdate{{UserId: f.peer, AiTopics: []string{"hợp đồng"}}}
		}); err != nil {
			t.Fatal(err)
		}
		want := mark(f.mate)
		if marked {
			want = "mate"
		}
		if p := f.peerProfile(); p.GetAiSummary() != want || len(p.GetAiTopics()) != 1 {
			t.Fatalf("marked %v: %v", marked, p)
		}
	}
}
