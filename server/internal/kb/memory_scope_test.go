package kb

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"
)

func TestRememberKeepsRepoAndMachineTopicsApart(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	repo := MemoryScope{Repo: "github.com/example/app"}
	everywhere, err := f.svc.Remember(ctx, me, RememberFact{Topic: "Quy ước", Fact: "Commit theo conventional commits."}, "")
	if err != nil {
		t.Fatal(err)
	}
	ofRepo, err := f.svc.Remember(ctx, me, RememberFact{Topic: "Quy ước", Fact: "Chạy pnpm lint trước khi push.", MemoryScope: MemoryScope{Repo: "GitHub.com/Example/App"}}, "")
	if err != nil {
		t.Fatal(err)
	}
	if ofRepo.DocumentID == everywhere.DocumentID || ofRepo.Action != "created" {
		t.Fatalf("a repo's topic of the same name is its own: %+v %+v", everywhere, ofRepo)
	}
	again, err := f.svc.Remember(ctx, me, RememberFact{Topic: "quy uoc", Fact: "Không commit file env.", MemoryScope: repo}, "")
	if err != nil || again.DocumentID != ofRepo.DocumentID || again.Action != "appended" {
		t.Fatalf("the same repo appends to its topic: %+v %v", again, err)
	}
	ofMachine, err := f.svc.Remember(ctx, me, RememberFact{Topic: "Quy ước", Fact: "Python sửa file đổi xuống dòng.", MemoryScope: MemoryScope{Machine: "pc-1"}}, "")
	if err != nil || ofMachine.DocumentID == everywhere.DocumentID || ofMachine.DocumentID == ofRepo.DocumentID {
		t.Fatalf("a machine's topic is its own: %+v %v", ofMachine, err)
	}
	for _, bad := range []RememberFact{
		{Topic: "X", Fact: "y", MemoryScope: MemoryScope{Repo: "no-slash"}},
		{Topic: "X", Fact: "y", MemoryScope: MemoryScope{Repo: "x.y/../../.."}},
		{Topic: "X", Fact: "y", MemoryScope: MemoryScope{Repo: "github.com/a/."}},
		{Topic: "X", Fact: "y", MemoryScope: MemoryScope{Machine: "Has Space"}},
		{Topic: "X", Fact: "y", ChatID: 42, MemoryScope: repo},
	} {
		if _, err := f.svc.Remember(ctx, me, bad, ""); !errors.Is(err, ErrInvalid) {
			t.Fatalf("%+v: %v, want invalid", bad, err)
		}
	}

	// A chat session reads only the topics of everywhere; a syncing machine reads every scope.
	index, err := f.svc.MemoryForAI(ctx, me, AIPathMCP, 0)
	if err != nil || len(index.Topics) != 1 || index.Topics[0].ID != everywhere.DocumentID {
		t.Fatalf("chat index: %+v %v", index.Topics, err)
	}
	page, err := f.svc.ReviewMemoryForAI(ctx, me, AIPathMCP, 0, false, 0, ReviewPageMax)
	if err != nil || len(page.Topics) != 1 {
		t.Fatalf("review without every scope: %+v %v", page.Topics, err)
	}
	page, err = f.svc.ReviewMemoryForAI(ctx, me, AIPathMCP, 0, true, 0, ReviewPageMax)
	if err != nil || len(page.Topics) != 3 {
		t.Fatalf("review of every scope: %+v %v", page.Topics, err)
	}
	scopes := map[string]MemoryScope{}
	for _, tp := range page.Topics {
		scopes[tp.ID] = tp.MemoryScope
	}
	if scopes[ofRepo.DocumentID] != repo || scopes[ofMachine.DocumentID] != (MemoryScope{Machine: "pc-1"}) || !scopes[everywhere.DocumentID].broad() {
		t.Fatalf("scopes as read: %+v", scopes)
	}
	mem, err := f.svc.GetMemory(ctx, me)
	if err != nil || len(mem.Topics) != 3 {
		t.Fatalf("the memory page shows every topic: %+v %v", mem.Topics, err)
	}
}

func TestReviewSetsAScope(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	topic := f.topic(f.owner, "Máy", "- 2026-07-01: Có GPU 16 GB.", "keep")
	other := f.topic(f.owner, "Máy khác", "- 2026-07-01: Có GPU 8 GB.", "repo:github.com/example/app")
	set := func(d Document, sc MemoryScope) ReviewChange {
		return ReviewChange{Kind: ReviewSetScope, TopicID: d.ID, Topic: d.Title, Version: d.Version, Scope: &sc, Reason: "Chỉ đúng cho một máy."}
	}
	done, err := f.svc.ApplyMemoryReview(ctx, me, []ReviewChange{set(topic, MemoryScope{Machine: "pc-1"}), set(other, MemoryScope{})}, "")
	if err != nil || len(done.Written) != 2 {
		t.Fatalf("apply: %+v %v", done, err)
	}
	got := map[string]Document{}
	for _, d := range done.Written {
		got[d.ID] = d
	}
	if tags := got[topic.ID].Tags; !slices.Contains(tags, "machine:pc-1") || !slices.Contains(tags, "keep") || got[topic.ID].Version != topic.Version {
		t.Fatalf("the scope joins the other tags, no new version: %+v", got[topic.ID])
	}
	if sc := scopeOfTags(got[other.ID].Tags); !sc.broad() {
		t.Fatalf("an empty scope makes the topic of everywhere: %+v", got[other.ID].Tags)
	}
	for _, bad := range []ReviewChange{
		{Kind: ReviewSetScope, TopicID: topic.ID, Topic: topic.Title, Version: topic.Version, Reason: "x"},
		{Kind: ReviewSetScope, TopicID: topic.ID, Topic: topic.Title, Version: topic.Version, Scope: &MemoryScope{Repo: "bad"}, Reason: "x"},
		{Kind: ReviewRemoveLine, TopicID: topic.ID, Topic: topic.Title, Version: topic.Version, Lines: []int{1}, Before: []string{"x"},
			Scope: &MemoryScope{}, Reason: "x", Evidence: []LineRef{ref(other, 1, "y")}},
	} {
		if _, err := f.svc.ApplyMemoryReview(ctx, me, []ReviewChange{bad}, ""); !errors.Is(err, ErrInvalid) {
			t.Fatalf("%+v: %v, want invalid", bad, err)
		}
	}
	tied := f.topic(f.owner, "Nhóm", "- 2026-07-01: Họp thứ Hai.", "chat:42")
	f.exec(`INSERT INTO kb.chat_ai_snapshots (tenant_id, user_id, chat_id, hidden_from_ai) VALUES ($1, $2, 42, false)`, tenant, f.owner)
	if _, err := f.svc.ApplyMemoryReview(ctx, me, []ReviewChange{set(tied, MemoryScope{Machine: "pc-1"})}, ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a chat's topic takes no machine: %v", err)
	}
}

func TestMemorySyncReportsAndLease(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	a, err := f.svc.ReportMemorySync(ctx, me, MemorySyncReport{Machine: "pc-1", Tools: []string{"codex", "claude", "claude"}, Stage: SyncHarvest, Count: 3, WantLease: true})
	if err != nil || !a.Lease {
		t.Fatalf("the first machine gets the lease: %+v %v", a, err)
	}
	b, err := f.svc.ReportMemorySync(ctx, me, MemorySyncReport{Machine: "mac-1", Stage: SyncRender, Count: 12, WantLease: true})
	if err != nil || b.Lease {
		t.Fatalf("a second machine waits while the lease lives: %+v %v", b, err)
	}
	if _, err := f.svc.ReportMemorySync(ctx, me, MemorySyncReport{Machine: "pc-1", Stage: SyncConsolidate, Count: 2, Error: "ai_failed"}); err != nil {
		t.Fatal(err)
	}
	machines, err := f.svc.MemorySyncMachines(ctx, me)
	if err != nil || len(machines) != 2 {
		t.Fatalf("machines: %+v %v", machines, err)
	}
	byName := map[string]MemorySyncMachine{}
	for _, m := range machines {
		byName[m.Machine] = m
	}
	pc := byName["pc-1"]
	if !pc.Lease || pc.Harvested != 3 || pc.Changes != 2 || pc.Error != "ai_failed" || !slices.Equal(pc.Tools, []string{"claude", "codex"}) || pc.HarvestedAt == nil {
		t.Fatalf("pc-1 as listed: %+v", pc)
	}
	if mac := byName["mac-1"]; mac.Lease || mac.Rendered != 12 || mac.RenderedAt == nil {
		t.Fatalf("mac-1 as listed: %+v", mac)
	}
	// A lease left to expire passes to the next machine that asks.
	f.exec(`UPDATE kb.memory_sync_lease SET until = $2 WHERE user_id = $1`, f.owner, f.svc.now().Add(-time.Minute))
	if b, err := f.svc.ReportMemorySync(ctx, me, MemorySyncReport{Machine: "mac-1", Stage: SyncSeen, WantLease: true}); err != nil || !b.Lease {
		t.Fatalf("an expired lease passes on: %+v %v", b, err)
	}
	if others, err := f.svc.MemorySyncMachines(ctx, Viewer{f.other}); err != nil || len(others) != 0 {
		t.Fatalf("another user sees none: %+v %v", others, err)
	}
	for _, bad := range []MemorySyncReport{{Stage: SyncSeen}, {Machine: "pc-1", Stage: "nap"}, {Machine: "pc-1", Stage: SyncSeen, Error: "Bad Code"}} {
		if _, err := f.svc.ReportMemorySync(ctx, me, bad); !errors.Is(err, ErrInvalid) {
			t.Fatalf("%+v: %v, want invalid", bad, err)
		}
	}
}

func TestReviewReadsPastTheSearchOffset(t *testing.T) {
	f := open(t)
	page, err := f.svc.ReviewMemoryForAI(context.Background(), Viewer{f.owner}, AIPathMCP, 0, true, MaxSearchOffset+100, ReviewPageMax)
	if err != nil || len(page.Topics) != 0 {
		t.Fatalf("a page past the search bound: %+v %v", page, err)
	}
	if _, err := f.svc.ReviewMemoryForAI(context.Background(), Viewer{f.owner}, AIPathMCP, 0, true, MaxReviewOffset+1, ReviewPageMax); !errors.Is(err, ErrInvalid) {
		t.Fatalf("past the review bound: %v, want invalid", err)
	}
}
