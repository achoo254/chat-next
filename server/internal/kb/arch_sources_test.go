package kb

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeJoiner records the channels it is asked to join and leave.
type fakeJoiner struct {
	mu            sync.Mutex
	joins, leaves []ArchChannelRequest
}

func (j *fakeJoiner) JoinArchChannel(_ context.Context, req ArchChannelRequest) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.joins = append(j.joins, req)
	return nil
}

func (j *fakeJoiner) LeaveArchChannel(_ context.Context, req ArchChannelRequest) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.leaves = append(j.leaves, req)
	return nil
}

func (j *fakeJoiner) counts() (int, int) {
	j.mu.Lock()
	defer j.mu.Unlock()
	return len(j.joins), len(j.leaves)
}

// archOpen is an open knowledge base with the architecture news set up, the
// owner's reader machine chosen and a recording joiner.
func archOpen(t *testing.T) (*fixture, int64, *fakeJoiner) {
	t.Helper()
	f := open(t)
	if err := f.svc.EnableArch(ArchConfig{SessionKey: intelKey}); err != nil {
		t.Fatal(err)
	}
	j := &fakeJoiner{}
	f.svc.SetArchJoiner(j)
	pc := f.machine(f.owner, "pc", 1)
	if _, err := f.svc.SetArchReader(context.Background(), Viewer{f.owner}, pc, ""); err != nil {
		t.Fatal(err)
	}
	return f, pc, j
}

func (f *fixture) archCandidates(machine int64, refs ...string) ArchCandidatesAdded {
	f.t.Helper()
	in := make([]ArchCandidateInput, len(refs))
	for i, r := range refs {
		in[i] = ArchCandidateInput{ArchSourceInput: ArchSourceInput{Kind: ArchKindTelegram, Ref: r, Title: "Kênh " + r}, Score: 70, SampleReason: "mẫu tốt"}
	}
	res, err := f.svc.AddArchCandidates(context.Background(), Viewer{f.owner}, machine, in, "")
	if err != nil {
		f.t.Fatal(err)
	}
	return res
}

// archSource is owner's source of kind telegram with ref.
func (f *fixture) archSource(owner int64, ref string) ArchSource {
	f.t.Helper()
	list, err := f.svc.ArchSources(context.Background(), Viewer{owner})
	if err != nil {
		f.t.Fatal(err)
	}
	for _, s := range list.Sources {
		if s.Ref == ref {
			return s
		}
	}
	f.t.Fatalf("no source %s in %+v", ref, list.Sources)
	return ArchSource{}
}

func (f *fixture) archDecide(machine, id int64, decision string) ArchDecided {
	f.t.Helper()
	p := 90
	res, err := f.svc.DecideArchSource(context.Background(), Viewer{f.owner}, machine, ArchDecision{ID: id, Decision: decision, P: &p, Reason: "lý do"}, "")
	if err != nil {
		f.t.Fatal(err)
	}
	return res
}

func TestArchOnlyTheChosenReader(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	me := Viewer{f.owner}
	mac := f.machine(f.owner, "mac", 2)
	theirs := f.machine(f.other, "theirs", 3)
	f.archCandidates(pc, "archnews")

	// The intelligence reader is offered as the default; the reader is its own choice.
	if _, err := f.svc.SetIntelReader(ctx, me, mac, ""); err != nil {
		t.Fatal(err)
	}
	list, err := f.svc.ArchSources(ctx, me)
	if err != nil || list.Reader == nil || list.Reader.MachineID != pc || list.IntelReader == nil || list.IntelReader.MachineID != mac {
		t.Fatalf("list %+v %v", list, err)
	}

	r, err := f.svc.ArchSourcesForReader(ctx, me, mac)
	if err != nil || r.Reader || len(r.Sources) != 0 {
		t.Fatalf("mac reads %+v %v", r, err)
	}
	r, err = f.svc.ArchSourcesForReader(ctx, me, pc)
	if err != nil || !r.Reader || len(r.Sources) != 1 || r.Sources[0].State != ArchCandidate {
		t.Fatalf("pc reads %+v %v", r, err)
	}
	id := r.Sources[0].ID
	p := 80
	_, err = f.svc.DecideArchSource(ctx, me, mac, ArchDecision{ID: id, Decision: ArchApprove, P: &p}, "")
	isErr(t, err, ErrArchNotReader, "decide from another machine")
	_, err = f.svc.ReportArchSources(ctx, me, mac, nil, "")
	isErr(t, err, ErrArchNotReader, "report from another machine")
	_, err = f.svc.AddArchCandidates(ctx, me, mac, []ArchCandidateInput{{ArchSourceInput: ArchSourceInput{Kind: ArchKindTelegram, Ref: "other_one"}}}, "")
	isErr(t, err, ErrArchNotReader, "candidates from another machine")
	_, err = f.svc.AddArchItems(ctx, me, mac, []ArchItemInput{archItem("arch-key-0001", id, "")}, "")
	isErr(t, err, ErrArchNotReader, "items from another machine")

	// Another owner reads and changes none of it, even naming my machine.
	if r, _ := f.svc.ArchSourcesForReader(ctx, Viewer{f.other}, pc); r.Reader {
		t.Fatal("another owner reads my sources")
	}
	other, err := f.svc.ArchSources(ctx, Viewer{f.other})
	if err != nil || len(other.Sources) != 0 || other.Reader != nil {
		t.Fatalf("other %+v %v", other, err)
	}
	_, err = f.svc.OverrideArchSource(ctx, Viewer{f.other}, id, ArchReject, "")
	isErr(t, err, ErrNotFound, "another owner overrides")
	_, err = f.svc.SetArchReader(ctx, me, theirs, "")
	isErr(t, err, ErrNotFound, "machine of another")
	otherPC := f.machine(f.other, "pc2", 4)
	if _, err := f.svc.SetArchReader(ctx, Viewer{f.other}, otherPC, ""); err != nil {
		t.Fatal(err)
	}
	_, err = f.svc.DecideArchSource(ctx, Viewer{f.other}, otherPC, ArchDecision{ID: id, Decision: ArchApprove, P: &p}, "")
	isErr(t, err, ErrNotFound, "another owner's reader decides on my source")
	if s := f.archSource(f.owner, "archnews"); s.State != ArchCandidate {
		t.Fatalf("changed by another %+v", s)
	}

	// A removed reader stops.
	f.exec(`UPDATE machines SET revoked_at = now() WHERE id = $1`, pc)
	_, err = f.svc.ReportArchSources(ctx, me, pc, nil, "")
	isErr(t, err, ErrArchNotReader, "removed machine")
	_, err = f.svc.ArchSources(ctx, Guest)
	isErr(t, err, ErrForbidden, "guest")
}

func TestArchCandidatesSkipExistingAndCapPerDay(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	refs := []string{"chan_01", "chan_02", "chan_03", "chan_04", "chan_05", "chan_06", "chan_07", "chan_08", "chan_09", "chan_10", "chan_11", "chan_12"}
	res := f.archCandidates(pc, refs...)
	if res.Added != ArchCandidatesPerDay || res.Capped != 2 || res.Existing != 0 {
		t.Fatalf("first %+v", res)
	}
	// Written another way, listed already; rejected ones are never brought back.
	f.archDecide(pc, f.archSource(f.owner, "chan_01").ID, ArchReject)
	res = f.archCandidates(pc, "@Chan_01", "chan_02")
	if res.Added != 0 || res.Existing != 2 {
		t.Fatalf("again %+v", res)
	}
	if s := f.archSource(f.owner, "chan_01"); s.State != ArchRejected {
		t.Fatalf("revived %+v", s)
	}
	// A source the owner added does not count against the scout's day.
	g, gpc, _ := archOpen(t)
	if _, err := g.svc.AddArchSource(ctx, Viewer{g.owner}, ArchSourceInput{Kind: ArchKindRSS, Ref: "https://blog.example.test/feed"}, ""); err != nil {
		t.Fatal(err)
	}
	if res := g.archCandidates(gpc, refs[:ArchCandidatesPerDay]...); res.Added != ArchCandidatesPerDay {
		t.Fatalf("owner's source counted %+v", res)
	}
	// The next day (Vietnam time) takes more.
	f.clock = f.clock.Add(24 * time.Hour)
	if res = f.archCandidates(pc, "chan_11", "chan_12"); res.Added != 2 {
		t.Fatalf("next day %+v", res)
	}
	// Invalid references are refused as a batch.
	_, err := f.svc.AddArchCandidates(ctx, Viewer{f.owner}, pc, []ArchCandidateInput{{ArchSourceInput: ArchSourceInput{Kind: ArchKindTelegram, Ref: "no spaces"}}}, "")
	isErr(t, err, ErrInvalid, "bad ref")
	_, err = f.svc.AddArchCandidates(ctx, Viewer{f.owner}, pc, []ArchCandidateInput{{ArchSourceInput: ArchSourceInput{Kind: "x", Ref: "abcd"}}}, "")
	isErr(t, err, ErrInvalid, "bad kind")
}

func TestArchDecisions(t *testing.T) {
	ctx := context.Background()
	f, pc, j := archOpen(t)
	me := Viewer{f.owner}
	f.archCandidates(pc, "approved", "later_one", "kept_one")

	// approve: on trial, waiting to be joined, the join asked once.
	a := f.archSource(f.owner, "approved")
	if res := f.archDecide(pc, a.ID, ArchApprove); !res.Applied || res.State != ArchTrial {
		t.Fatalf("approve %+v", res)
	}
	a = f.archSource(f.owner, "approved")
	if a.State != ArchTrial || a.TrialSince == nil || !a.TrialSince.Equal(f.clock) || a.ReadState != ArchReadWaitingJoin ||
		a.JoinRequestedAt == nil || a.DecidedBy != ArchByAdvisor || a.DecisionP == nil || *a.DecisionP != 90 || a.DecisionReason != "lý do" {
		t.Fatalf("approved %+v", a)
	}
	if joins, _ := j.counts(); joins != 1 || j.joins[0].Ref != "approved" || j.joins[0].SourceID != a.ID {
		t.Fatalf("joins %+v", j.joins)
	}

	// later: asked again in seven days, not before.
	l := f.archSource(f.owner, "later_one")
	f.archDecide(pc, l.ID, ArchLater)
	l = f.archSource(f.owner, "later_one")
	if l.State != ArchCandidate || l.AskCount != 1 || l.NextAskAt == nil || !l.NextAskAt.Equal(f.clock.Add(7*24*time.Hour)) {
		t.Fatalf("later %+v", l)
	}
	due := func() map[string]bool {
		t.Helper()
		r, err := f.svc.ArchSourcesForReader(ctx, me, pc)
		if err != nil {
			t.Fatal(err)
		}
		out := map[string]bool{}
		for _, s := range r.Sources {
			out[s.Ref] = true
		}
		return out
	}
	if d := due(); d["later_one"] || !d["approved"] || !d["kept_one"] {
		t.Fatalf("due %v", d)
	}
	f.clock = f.clock.Add(7*24*time.Hour + time.Minute)
	if d := due(); !d["later_one"] {
		t.Fatalf("due after a week %v", d)
	}

	// keep fits only a trial; approve does not fit a source on trial.
	k := f.archSource(f.owner, "kept_one")
	if res := f.archDecide(pc, k.ID, ArchKeep); res.Applied || res.Ignored != ArchIgnoredState {
		t.Fatalf("keep a candidate %+v", res)
	}
	if res := f.archDecide(pc, a.ID, ArchApprove); res.Applied || res.Ignored != ArchIgnoredState {
		t.Fatalf("approve twice %+v", res)
	}
	// Joined for this feature, then kept, then dropped: the channel is left.
	if err := f.svc.RecordArchChannel(ctx, f.owner, a.ID, ArchChannel{ChatID: 9901, ByFeature: true}); err != nil {
		t.Fatal(err)
	}
	if a = f.archSource(f.owner, "approved"); a.ChatID == nil || *a.ChatID != 9901 || !a.JoinedByFeature || a.ReadState != ArchReadOK {
		t.Fatalf("joined %+v", a)
	}
	if res := f.archDecide(pc, a.ID, ArchKeep); !res.Applied || res.State != ArchActive {
		t.Fatalf("keep %+v", res)
	}
	if res := f.archDecide(pc, a.ID, ArchDrop); !res.Applied || res.State != ArchDropped {
		t.Fatalf("drop %+v", res)
	}
	if _, leaves := j.counts(); leaves != 1 || j.leaves[0].ChatID != 9901 {
		t.Fatalf("leaves %+v", j.leaves)
	}
	// A retry of the same decision with its op id asks nothing again.
	p := 70
	d := ArchDecision{ID: k.ID, Decision: ArchReject, P: &p}
	for range 2 {
		if _, err := f.svc.DecideArchSource(ctx, me, pc, d, "decide-1"); err != nil {
			t.Fatal(err)
		}
	}
	if s := f.archSource(f.owner, "kept_one"); s.State != ArchRejected {
		t.Fatalf("rejected %+v", s)
	}
	_, err := f.svc.DecideArchSource(ctx, me, pc, ArchDecision{ID: k.ID, Decision: ArchApprove}, "")
	isErr(t, err, ErrInvalid, "no p")
	_, err = f.svc.DecideArchSource(ctx, me, pc, ArchDecision{ID: 999999, Decision: ArchApprove, P: &p}, "")
	isErr(t, err, ErrNotFound, "no such source")
}

// The owner's decision always wins: the Advisor's later decisions on that
// source change nothing.
func TestArchOwnerOverrideWins(t *testing.T) {
	ctx := context.Background()
	f, pc, j := archOpen(t)
	me := Viewer{f.owner}
	f.archCandidates(pc, "owner_no", "owner_yes")
	no, yes := f.archSource(f.owner, "owner_no"), f.archSource(f.owner, "owner_yes")

	if _, err := f.svc.OverrideArchSource(ctx, me, no.ID, ArchReject, ""); err != nil {
		t.Fatal(err)
	}
	if res := f.archDecide(pc, no.ID, ArchApprove); res.Applied || res.Ignored != ArchIgnoredOwner || res.State != ArchRejected {
		t.Fatalf("advisor over the owner %+v", res)
	}
	if s := f.archSource(f.owner, "owner_no"); s.State != ArchRejected || s.DecidedBy != ArchByOwner || s.DecisionP != nil {
		t.Fatalf("owner's reject %+v", s)
	}

	list, err := f.svc.OverrideArchSource(ctx, me, yes.ID, ArchApprove, "")
	if err != nil || len(list.Sources) != 2 {
		t.Fatalf("override %+v %v", list, err)
	}
	if res := f.archDecide(pc, yes.ID, ArchDrop); res.Applied || res.Ignored != ArchIgnoredOwner {
		t.Fatalf("advisor drops the owner's source %+v", res)
	}
	if s := f.archSource(f.owner, "owner_yes"); s.State != ArchTrial || s.ReadState != ArchReadWaitingJoin {
		t.Fatalf("owner's approve %+v", s)
	}
	if joins, _ := j.counts(); joins != 1 {
		t.Fatalf("joins %d", joins)
	}
	// The owner may still change their mind.
	if _, err := f.svc.OverrideArchSource(ctx, me, no.ID, ArchApprove, ""); err != nil {
		t.Fatal(err)
	}
	if s := f.archSource(f.owner, "owner_no"); s.State != ArchTrial {
		t.Fatalf("owner re-approves %+v", s)
	}
	_, err = f.svc.OverrideArchSource(ctx, me, no.ID, ArchLater, "")
	isErr(t, err, ErrInvalid, "owner later")

	// Added by hand: on trial at once, by the owner; adding again approves.
	list, err = f.svc.AddArchSource(ctx, me, ArchSourceInput{Kind: ArchKindGitHubRepo, Ref: "Example/Repo", Title: "Repo"}, "")
	if err != nil {
		t.Fatal(err)
	}
	var added *ArchSource
	for i := range list.Sources {
		if list.Sources[i].Ref == "example/repo" {
			added = &list.Sources[i]
		}
	}
	if added == nil || added.State != ArchTrial || added.DecidedBy != ArchByOwner || added.Origin != ArchOriginOwner || added.ReadState != ArchReadOK {
		t.Fatalf("added %+v", added)
	}
}

// At most ArchJoinsPerDay channels are joined a day; the rest wait, and the
// owner's approval the next day asks again.
func TestArchJoinCapPerDay(t *testing.T) {
	ctx := context.Background()
	f, pc, j := archOpen(t)
	refs := []string{"join_1", "join_2", "join_3", "join_4", "join_5", "join_6"}
	f.archCandidates(pc, refs...)
	for _, r := range refs {
		f.archDecide(pc, f.archSource(f.owner, r).ID, ArchApprove)
	}
	if joins, _ := j.counts(); joins != ArchJoinsPerDay {
		t.Fatalf("joins %d", joins)
	}
	sixth := f.archSource(f.owner, "join_6")
	if sixth.State != ArchTrial || sixth.ReadState != ArchReadWaitingJoin || sixth.JoinRequestedAt != nil {
		t.Fatalf("sixth %+v", sixth)
	}
	if n := f.count(`SELECT count FROM kb.arch_joins WHERE owner_id = $1`, f.owner); n != ArchJoinsPerDay {
		t.Fatalf("counted %d", n)
	}
	f.clock = f.clock.Add(24 * time.Hour)
	if _, err := f.svc.OverrideArchSource(ctx, Viewer{f.owner}, sixth.ID, ArchApprove, ""); err != nil {
		t.Fatal(err)
	}
	if joins, _ := j.counts(); joins != ArchJoinsPerDay+1 {
		t.Fatalf("joins next day %d", joins)
	}
	if s := f.archSource(f.owner, "join_6"); s.JoinRequestedAt == nil {
		t.Fatalf("not asked %+v", s)
	}
}

func TestArchReport(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	me := Viewer{f.owner}
	if _, err := f.svc.AddArchSource(ctx, me, ArchSourceInput{Kind: ArchKindHNQuery, Ref: "rate limit"}, ""); err != nil {
		t.Fatal(err)
	}
	f.archCandidates(pc, "waiting", "candidate")
	f.archDecide(pc, f.archSource(f.owner, "waiting").ID, ArchApprove)
	hn, waiting, cand := f.archSource(f.owner, "rate limit"), f.archSource(f.owner, "waiting"), f.archSource(f.owner, "candidate")
	cursor := "1733400000"
	report := []ArchSourceUpdate{
		{ID: hn.ID, Cursor: &cursor, SeenAdd: 12, KeptAdd: 3, ReadState: ArchReadOK},
		{ID: waiting.ID, SeenAdd: 20, KeptAdd: 2, ReadState: ArchReadOK},
		{ID: cand.ID, SeenAdd: 5, ReadState: ArchReadOK},
	}
	// The same report twice with its op id counts once.
	for range 2 {
		res, err := f.svc.ReportArchSources(ctx, me, pc, report, "look-1")
		if err != nil || res.Updated != 2 {
			t.Fatalf("report %+v %v", res, err)
		}
	}
	hn = f.archSource(f.owner, "rate limit")
	if hn.Cursor == nil || *hn.Cursor != cursor || hn.Seen != 12 || hn.Kept != 3 || hn.ReadAt == nil {
		t.Fatalf("hn %+v", hn)
	}
	if w := f.archSource(f.owner, "waiting"); w.ReadState != ArchReadWaitingJoin || w.Seen != 20 {
		t.Fatalf("waiting %+v", w)
	}
	if c := f.archSource(f.owner, "candidate"); c.Seen != 0 {
		t.Fatalf("a candidate counted %+v", c)
	}
	// A report without a cursor keeps it; an error is recorded.
	if _, err := f.svc.ReportArchSources(ctx, me, pc, []ArchSourceUpdate{{ID: hn.ID, ReadState: ArchReadError, Error: "rate_limited"}}, ""); err != nil {
		t.Fatal(err)
	}
	if hn = f.archSource(f.owner, "rate limit"); *hn.Cursor != cursor || hn.ReadState != ArchReadError || hn.Error != "rate_limited" {
		t.Fatalf("after error %+v", hn)
	}
	_, err := f.svc.ReportArchSources(ctx, me, pc, []ArchSourceUpdate{{ID: hn.ID, ReadState: ArchReadWaitingJoin}}, "")
	isErr(t, err, ErrInvalid, "machine cannot set waiting_join")
	_, err = f.svc.ReportArchSources(ctx, me, pc, []ArchSourceUpdate{{ID: hn.ID, ReadState: ArchReadOK, SeenAdd: -1}}, "")
	isErr(t, err, ErrInvalid, "negative count")
}

// A source whose chat is hidden from AI says so.
func TestArchSourceHiddenFromAI(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	f.archCandidates(pc, "hidden_chan")
	s := f.archSource(f.owner, "hidden_chan")
	f.archDecide(pc, s.ID, ArchApprove)
	if s.HiddenFromAI {
		t.Fatal("hidden before any chat")
	}
	f.joinChat(9902, f.owner)
	if err := f.svc.RecordArchChannel(ctx, f.owner, s.ID, ArchChannel{ChatID: 9902, ByFeature: true}); err != nil {
		t.Fatal(err)
	}
	if s = f.archSource(f.owner, "hidden_chan"); s.HiddenFromAI {
		t.Fatalf("shown chat marked %+v", s)
	}
	f.exec(`UPDATE chat_members SET hidden_from_ai = true WHERE chat_id = 9902 AND user_id = $1`, f.owner)
	r, err := f.svc.ArchSourcesForReader(ctx, Viewer{f.owner}, pc)
	if err != nil || len(r.Sources) != 1 || !r.Sources[0].HiddenFromAI {
		t.Fatalf("reading %+v %v", r, err)
	}
	if err := f.svc.RecordArchChannel(ctx, f.other, s.ID, ArchChannel{ChatID: 9902}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another owner records: %v", err)
	}
}

func TestArchKeywords(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	me := Viewer{f.owner}
	list, err := f.svc.SetArchKeywords(ctx, me, []string{" rate limit ", "Rate Limit", "connection pool"}, "")
	if err != nil || len(list.Keywords) != 2 || list.Keywords[0] != "rate limit" {
		t.Fatalf("keywords %+v %v", list.Keywords, err)
	}
	r, err := f.svc.ArchSourcesForReader(ctx, me, pc)
	if err != nil || len(r.Keywords) != 2 {
		t.Fatalf("reading %+v %v", r, err)
	}
	many := make([]string, ArchKeywordsMax+1)
	for i := range many {
		many[i] = "k" + string(rune('a'+i%26)) + string(rune('a'+i/26))
	}
	_, err = f.svc.SetArchKeywords(ctx, me, many, "")
	isErr(t, err, ErrInvalid, "too many keywords")
	_, err = f.svc.SetArchKeywords(ctx, me, []string{strings.Repeat("a", 61)}, "")
	isErr(t, err, ErrInvalid, "too long")
	// Keywords stay when the reader changes.
	if list, err = f.svc.SetArchReader(ctx, me, 0, ""); err != nil || list.Reader != nil || len(list.Keywords) != 2 {
		t.Fatalf("no reader %+v %v", list, err)
	}
}

func TestArchGoesWithTheAccount(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	if err := f.svc.EnableArch(ArchConfig{SessionKey: intelKey}); err != nil {
		t.Fatal(err)
	}
	pc := f.machine(f.gone, "pc", 1)
	gone := Viewer{f.gone}
	if _, err := f.svc.SetArchReader(ctx, gone, pc, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.AddArchCandidates(ctx, gone, pc, []ArchCandidateInput{{ArchSourceInput: ArchSourceInput{Kind: ArchKindTelegram, Ref: "gone_chan"}, Score: 50}}, ""); err != nil {
		t.Fatal(err)
	}
	list, err := f.svc.ArchSources(ctx, gone)
	if err != nil {
		t.Fatal(err)
	}
	id := list.Sources[0].ID
	p := 90
	if _, err := f.svc.DecideArchSource(ctx, gone, pc, ArchDecision{ID: id, Decision: ArchApprove, P: &p}, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.AddArchItems(ctx, gone, pc, []ArchItemInput{archItem("gone-key-01", id, "https://blog.example.test/a")}, ""); err != nil {
		t.Fatal(err)
	}
	f.deleteAccount(f.gone)
	if _, err := f.svc.DeleteAccount(ctx, f.gone); err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{"arch_items", "arch_sources", "arch_settings", "arch_joins"} {
		if n := f.count(`SELECT count(*) FROM kb.`+table+` WHERE owner_id = $1`, f.gone); n != 0 {
			t.Fatalf("%s: %d rows left", table, n)
		}
	}
}
