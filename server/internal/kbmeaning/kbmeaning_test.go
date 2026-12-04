package kbmeaning

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"app.local/server/internal/kb"
)

// fakeKB answers the reads with fixed documents and records what it was
// asked for.
type fakeKB struct {
	candidates []kb.MeaningCandidate
	passages   []kb.MeaningPassage
	askedIDs   []string
	hitRefs    []kb.MeaningRef
}

func (f *fakeKB) CandidatesForAI(context.Context, kb.Viewer, kb.AIPath, kb.SearchScope) ([]kb.MeaningCandidate, error) {
	return f.candidates, nil
}

func (f *fakeKB) PassagesForAI(_ context.Context, _ kb.Viewer, _ kb.AIPath, _ kb.SearchScope, ids []string) ([]kb.MeaningPassage, error) {
	f.askedIDs = ids
	var out []kb.MeaningPassage
	for _, p := range f.passages {
		if slices.Contains(ids, p.DocumentID) {
			out = append(out, p)
		}
	}
	return out, nil
}

func (f *fakeKB) MeaningHitsForAI(_ context.Context, _ kb.Viewer, _ kb.AIPath, _ kb.SearchScope, refs []kb.MeaningRef) ([]kb.SearchHit, error) {
	f.hitRefs = refs
	out := make([]kb.SearchHit, 0, len(refs))
	for _, r := range refs {
		out = append(out, kb.SearchHit{Document: kb.Document{ID: r.DocumentID}, Anchor: r.Anchor})
	}
	return out, nil
}

const owner, machineA, machineB = int64(7), int64(70), int64(71)

func newFake() *fakeKB {
	return &fakeKB{
		candidates: []kb.MeaningCandidate{{ID: "doc-1", Title: "Cà phê"}, {ID: "doc-2", Title: "Trà"}},
		passages: []kb.MeaningPassage{
			{DocumentID: "doc-1", Anchor: "pha", Text: "Ủ 30 giây"},
			{DocumentID: "doc-2", Anchor: "nuoc", Text: "Nước 80 độ"},
		},
	}
}

type searchResult struct {
	state State
	hits  []kb.SearchHit
	err   error
}

func search(c *Coordinator) chan searchResult {
	out := make(chan searchResult, 1)
	go func() {
		state, hits, err := c.Search(context.Background(), owner, "pha cà phê thế nào", kb.SearchPersonal)
		out <- searchResult{state, hits, err}
	}()
	return out
}

// waitPolling holds a poll for machine and reports when it is woken.
func waitPolling(c *Coordinator, machine int64) chan bool {
	woke := make(chan bool, 1)
	go func() { woke <- c.Wait(context.Background(), owner, machine) }()
	// Let the poll register before a search starts.
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		c.mu.Lock()
		_, ok := c.waiters[owner][machine]
		c.mu.Unlock()
		if ok {
			break
		}
		time.Sleep(time.Millisecond)
	}
	return woke
}

func TestNoMachineMeansMachineOff(t *testing.T) {
	c := New(newFake())
	start := time.Now()
	state, hits, err := c.Search(context.Background(), owner, "q", kb.SearchPersonal)
	if err != nil || state != StateMachineOff || hits != nil {
		t.Fatalf("Search = %s, %v, %v; want machine_off at once", state, hits, err)
	}
	if time.Since(start) > 100*time.Millisecond {
		t.Fatal("a search with no machine waited")
	}
}

// A machine wakes with no detail, claims, reads passages of the documents
// it picked and puts back hits; refs it was never sent and weak scores are
// dropped, and the hits are read again for the owner.
func TestSearchOnTheOwnersMachine(t *testing.T) {
	f := newFake()
	c := New(f)
	woke := waitPolling(c, machineA)
	res := search(c)
	if !<-woke {
		t.Fatal("the poll was not woken by the search")
	}
	ctx := context.Background()
	claim, err := c.Claim(ctx, owner, machineA, "")
	if err != nil || claim.WorkID == "" || claim.Query != "pha cà phê thế nào" || len(claim.Documents) != 2 {
		t.Fatalf("Claim = %+v, %v", claim, err)
	}
	if claim.Documents[0].Ref != "D1" || claim.Documents[0].Title != "Cà phê" || claim.MsLeft <= 0 || claim.ValidForMs != 500 {
		t.Fatalf("claim documents %+v, ms left %d, valid for %d", claim.Documents, claim.MsLeft, claim.ValidForMs)
	}
	if other, err := c.Claim(ctx, owner, machineB, ""); err != nil || other.WorkID != "" {
		t.Fatalf("a second machine claimed %+v, %v; want nothing left", other, err)
	}
	if _, err := c.Passages(ctx, owner, machineB, claim.WorkID, []string{"D1"}); !errors.Is(err, ErrWorkNotFound) {
		t.Fatalf("another machine read passages: %v", err)
	}
	if _, err := c.Passages(ctx, owner, machineA, claim.WorkID, []string{"D1", "D2", "D3", "D4"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("4 refs: %v, want invalid", err)
	}
	passages, err := c.Passages(ctx, owner, machineA, claim.WorkID, []string{"D1", "D9"})
	if err != nil || len(passages) != 1 || passages[0].Ref != "P1" || passages[0].Title != "Cà phê" {
		t.Fatalf("Passages = %+v, %v", passages, err)
	}
	if !slices.Equal(f.askedIDs, []string{"doc-1"}) {
		t.Fatalf("passages read for %v, want only doc-1 (D9 was never sent)", f.askedIDs)
	}
	if err := c.Put(machineB, claim.WorkID, nil, false); !errors.Is(err, ErrWorkNotFound) {
		t.Fatalf("another machine put a result: %v", err)
	}
	if err := c.Put(machineA, claim.WorkID, []Hit{{Ref: "P1", Relevance: 0.9}, {Ref: "P7", Relevance: 1}, {Ref: "P1", Relevance: 0.2}}, false); err != nil {
		t.Fatal(err)
	}
	r := <-res
	if r.err != nil || r.state != StateOK || len(r.hits) != 1 || r.hits[0].Document.ID != "doc-1" || r.hits[0].Anchor != "pha" {
		t.Fatalf("Search = %+v", r)
	}
	if len(f.hitRefs) != 1 || f.hitRefs[0].Relevance != 0.9 {
		t.Fatalf("hits read again for %+v, want only P1 at 0.9", f.hitRefs)
	}
	if err := c.Put(machineA, claim.WorkID, nil, false); !errors.Is(err, ErrWorkNotFound) {
		t.Fatalf("a finished search took a second result: %v", err)
	}
}

func TestUnclaimedSearchHasNoAnswer(t *testing.T) {
	c := New(newFake())
	woke := waitPolling(c, machineA)
	start := time.Now()
	r := <-search(c)
	<-woke
	if r.state != StateNoAnswer || r.err != nil {
		t.Fatalf("Search = %+v, want no_answer", r)
	}
	if took := time.Since(start); took < claimWithin || took > claimWithin+time.Second {
		t.Fatalf("no_answer after %s, want about %s", took, claimWithin)
	}
}

// A machine that just ended its poll still counts as on, and a machine
// whose sign-in lacks kb:read ends the search as no_permission.
func TestRefusedMachineMeansNoPermission(t *testing.T) {
	c := New(newFake())
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	c.Wait(ctx, owner, machineA)
	res := search(c)
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		c.mu.Lock()
		waiting := c.waiting(owner)
		c.mu.Unlock()
		if waiting {
			break
		}
		time.Sleep(time.Millisecond)
	}
	if !c.Wait(context.Background(), owner, machineA) {
		t.Fatal("a poll that starts while a search waits must return at once")
	}
	c.Refuse(owner)
	if r := <-res; r.state != StateNoPermission {
		t.Fatalf("Search = %+v, want no_permission", r)
	}
}

func TestFailedSearch(t *testing.T) {
	c := New(newFake())
	woke := waitPolling(c, machineA)
	res := search(c)
	<-woke
	claim, err := c.Claim(context.Background(), owner, machineA, "")
	if err != nil {
		t.Fatal(err)
	}
	again, err := c.Claim(context.Background(), owner, machineA, claim.WorkID)
	if err != nil || again.WorkID != claim.WorkID || len(again.Documents) != 2 {
		t.Fatalf("reading the claim again = %+v, %v", again, err)
	}
	if err := c.Put(machineA, claim.WorkID, nil, true); err != nil {
		t.Fatal(err)
	}
	if r := <-res; r.state != StateFailed || len(r.hits) != 0 {
		t.Fatalf("Search = %+v, want failed", r)
	}
}
