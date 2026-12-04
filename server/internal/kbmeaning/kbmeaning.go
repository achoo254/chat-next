// Package kbmeaning runs a search by meaning of the knowledge base on a
// tunelo machine of the searching user (ADR 0035). The server keeps no AI
// key: a search waits in memory, a machine of the same owner that holds a
// long poll is woken with no detail, takes the search (the query and the
// owner's documents AI may read, read now), asks Jev with the owner's own
// key and puts back which passages answer. Every read goes through the
// hidden from AI rule of package kb right before it leaves, and the hits
// are read again for the owner before the web shows them: the machine
// ranks documents, it never grants one.
//
// The keyword search never waits for this one: the web asks both at once.
// A search lasts at most Budget; a search no machine takes within
// claimWithin ends as no_answer.
package kbmeaning

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"math"
	"strconv"
	"sync"
	"time"

	"app.local/server/internal/kb"
)

// Timings of a search.
const (
	// Budget bounds a whole search, from the web's request to its answer.
	Budget = 4 * time.Second
	// PollHold is how long a machine's poll is held (under nginx's 60 s).
	PollHold = 25 * time.Second
	// machineGrace: a machine between two polls still counts as on.
	machineGrace = 3 * time.Second
	// claimWithin: nobody took the search (a connection open on paper only,
	// or a machine busy with another search).
	claimWithin = 1500 * time.Millisecond
	// ValidFor: a claim older than this is read again before it is sent on.
	ValidFor = 500 * time.Millisecond
	// maxRefs bounds the documents whose passages a machine reads.
	maxRefs = 3
	// maxHits bounds what the web gets.
	maxHits = 10
	// minRelevance: a passage scored lower does not count as an answer.
	minRelevance = 0.5
)

// State is how a search by meaning ended.
type State string

// The states of a search.
const (
	StateOK           State = "ok"
	StateMachineOff   State = "machine_off"
	StateNoAnswer     State = "no_answer"
	StateNoPermission State = "no_permission"
	StateFailed       State = "failed"
)

// Errors of the machine calls.
var (
	// ErrWorkNotFound: the search is not this machine's, finished or out of
	// time.
	ErrWorkNotFound = errors.New("kbmeaning: work not found")
	// ErrInvalid: a malformed call.
	ErrInvalid = errors.New("kbmeaning: invalid")
)

// KB is what the searches read (kb.Service), always for AI.
type KB interface {
	CandidatesForAI(ctx context.Context, v kb.Viewer, path kb.AIPath, scope kb.SearchScope) ([]kb.MeaningCandidate, error)
	PassagesForAI(ctx context.Context, v kb.Viewer, path kb.AIPath, scope kb.SearchScope, ids []string) ([]kb.MeaningPassage, error)
	MeaningHitsForAI(ctx context.Context, v kb.Viewer, path kb.AIPath, scope kb.SearchScope, refs []kb.MeaningRef) ([]kb.SearchHit, error)
}

// Candidate, Passage and Hit are what a machine sees and sends: refs valid
// within one search only.
type (
	Candidate struct{ Ref, Title, Summary string }
	Passage   struct{ Ref, Title, Heading, Text string }
	Hit       struct {
		Ref       string
		Relevance float64
	}
)

// Claim is a search a machine took.
type Claim struct {
	WorkID     string
	Query      string
	Documents  []Candidate
	MsLeft     int
	ValidForMs int
}

// Coordinator holds the searches that wait and the machines that poll.
type Coordinator struct {
	kb  KB
	now func() time.Time

	mu       sync.Mutex
	waiters  map[int64]map[int64]chan struct{} // owner -> machine -> wake
	lastPoll map[int64]time.Time               // owner -> when a poll last ended
	works    map[string]*work
}

type work struct {
	id       string
	owner    int64
	query    string
	scope    kb.SearchScope
	deadline time.Time
	machine  int64             // 0 until claimed
	docs     map[string]string // D01 -> document id
	passages map[string]kb.MeaningRef
	titles   map[string]string // document id -> title
	done     chan outcome
	finished bool
}

type outcome struct {
	state State
	refs  []kb.MeaningRef
}

// New returns a coordinator reading through k.
func New(k KB) *Coordinator {
	return &Coordinator{kb: k, now: time.Now,
		waiters: map[int64]map[int64]chan struct{}{}, lastPoll: map[int64]time.Time{}, works: map[string]*work{}}
}

// ------------------------------------------------------------ web side

// Search runs one search by meaning of owner's documents in scope and
// returns its state and hits, within Budget. query is checked by the
// caller (as for kb.SearchRequest).
func (c *Coordinator) Search(ctx context.Context, owner int64, query string, scope kb.SearchScope) (State, []kb.SearchHit, error) {
	ctx, cancel := context.WithTimeout(ctx, Budget)
	defer cancel()
	id, err := newID()
	if err != nil {
		return "", nil, err
	}
	w := &work{id: id, owner: owner, query: query, scope: scope, deadline: c.now().Add(Budget), done: make(chan outcome, 1)}
	c.mu.Lock()
	machines := c.waiters[owner]
	if len(machines) == 0 && c.now().Sub(c.lastPoll[owner]) > machineGrace {
		c.mu.Unlock()
		return StateMachineOff, nil, nil
	}
	c.works[id] = w
	for _, wake := range machines {
		select {
		case wake <- struct{}{}:
		default:
		}
	}
	c.mu.Unlock()
	defer c.forget(w)

	claimTimer := time.NewTimer(claimWithin)
	defer claimTimer.Stop()
	for {
		select {
		case out := <-w.done:
			if out.state != StateOK {
				return out.state, nil, nil
			}
			hits, err := c.kb.MeaningHitsForAI(context.WithoutCancel(ctx), kb.Viewer{UserID: owner}, kb.AIPathSemanticSearch, scope, out.refs)
			if err != nil {
				return "", nil, err
			}
			return StateOK, hits[:min(len(hits), maxHits)], nil
		case <-claimTimer.C:
			c.mu.Lock()
			unclaimed := w.machine == 0
			c.mu.Unlock()
			if unclaimed {
				return StateNoAnswer, nil, nil
			}
		case <-ctx.Done():
			return StateNoAnswer, nil, nil
		}
	}
}

func (c *Coordinator) forget(w *work) {
	c.mu.Lock()
	defer c.mu.Unlock()
	w.finished = true
	delete(c.works, w.id)
}

// ------------------------------------------------------------ machine side

// Wait holds a machine's poll until a search of its owner waits (true) or
// PollHold passes or ctx ends (false).
func (c *Coordinator) Wait(ctx context.Context, owner, machine int64) bool {
	wake := make(chan struct{}, 1)
	c.mu.Lock()
	if c.waiting(owner) {
		c.mu.Unlock()
		return true
	}
	if c.waiters[owner] == nil {
		c.waiters[owner] = map[int64]chan struct{}{}
	}
	c.waiters[owner][machine] = wake
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		if c.waiters[owner][machine] == wake {
			delete(c.waiters[owner], machine)
			if len(c.waiters[owner]) == 0 {
				delete(c.waiters, owner)
			}
		}
		c.lastPoll[owner] = c.now()
		c.mu.Unlock()
	}()
	t := time.NewTimer(PollHold)
	defer t.Stop()
	select {
	case <-wake:
		return true
	case <-t.C:
		return false
	case <-ctx.Done():
		return false
	}
}

// waiting reports whether a search of owner waits for a machine; c.mu is
// held.
func (c *Coordinator) waiting(owner int64) bool {
	for _, w := range c.works {
		if w.owner == owner && w.machine == 0 && !w.finished {
			return true
		}
	}
	return false
}

// Claim takes the oldest waiting search of owner for machine (workID
// empty), or reads the claimed search workID again. It returns a zero
// Claim when none waits. A machine whose sign-in lacks kb:read calls
// Refuse instead.
func (c *Coordinator) Claim(ctx context.Context, owner, machine int64, workID string) (Claim, error) {
	c.mu.Lock()
	var w *work
	if workID == "" {
		for _, x := range c.works {
			if x.owner == owner && x.machine == 0 && !x.finished && (w == nil || x.deadline.Before(w.deadline)) {
				w = x
			}
		}
		if w == nil {
			c.mu.Unlock()
			return Claim{}, nil
		}
		w.machine = machine
	} else if w = c.works[workID]; w == nil || w.machine != machine || w.finished {
		c.mu.Unlock()
		return Claim{}, ErrWorkNotFound
	}
	query, scope, deadline := w.query, w.scope, w.deadline
	c.mu.Unlock()

	docs, err := c.kb.CandidatesForAI(ctx, kb.Viewer{UserID: owner}, kb.AIPathSemanticSearch, scope)
	if err != nil {
		c.finish(w, outcome{state: StateFailed})
		return Claim{}, err
	}
	refs := make(map[string]string, len(docs))
	titles := make(map[string]string, len(docs))
	out := Claim{WorkID: w.id, Query: query, Documents: make([]Candidate, 0, len(docs)),
		MsLeft: int(time.Until(deadline) / time.Millisecond), ValidForMs: int(ValidFor / time.Millisecond)}
	for i, d := range docs {
		ref := "D" + strconv.Itoa(i+1)
		refs[ref] = d.ID
		titles[d.ID] = d.Title
		out.Documents = append(out.Documents, Candidate{Ref: ref, Title: d.Title, Summary: d.Summary})
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if w.finished {
		return Claim{}, ErrWorkNotFound
	}
	w.docs, w.titles = refs, titles
	if out.MsLeft <= 0 {
		return Claim{}, ErrWorkNotFound
	}
	return out, nil
}

// Refuse ends the waiting search of owner as no_permission: the machine's
// sign-in cannot read the knowledge base.
func (c *Coordinator) Refuse(owner int64) {
	c.mu.Lock()
	var hit []*work
	for _, w := range c.works {
		if w.owner == owner && !w.finished && w.machine == 0 {
			hit = append(hit, w)
		}
	}
	c.mu.Unlock()
	for _, w := range hit {
		c.finish(w, outcome{state: StateNoPermission})
	}
}

// Passages reads the passages of up to maxRefs documents of the claimed
// search, now.
func (c *Coordinator) Passages(ctx context.Context, owner, machine int64, workID string, refs []string) ([]Passage, error) {
	if len(refs) > maxRefs {
		return nil, fmt.Errorf("%w: at most %d documents", ErrInvalid, maxRefs)
	}
	w, err := c.claimed(machine, workID)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	ids := make([]string, 0, len(refs))
	for _, r := range refs {
		if id, ok := w.docs[r]; ok {
			ids = append(ids, id)
		}
	}
	scope := w.scope
	c.mu.Unlock()
	found, err := c.kb.PassagesForAI(ctx, kb.Viewer{UserID: owner}, kb.AIPathSemanticSearch, scope, ids)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if w.finished {
		return nil, ErrWorkNotFound
	}
	w.passages = make(map[string]kb.MeaningRef, len(found))
	out := make([]Passage, 0, len(found))
	for i, p := range found {
		ref := "P" + strconv.Itoa(i+1)
		w.passages[ref] = kb.MeaningRef{DocumentID: p.DocumentID, Anchor: p.Anchor}
		out = append(out, Passage{Ref: ref, Title: w.titles[p.DocumentID], Heading: p.Heading, Text: p.Text})
	}
	return out, nil
}

// Put ends the claimed search with the passages that answer it; refs it
// did not send are dropped. failed ends it as failed.
func (c *Coordinator) Put(machine int64, workID string, hits []Hit, failed bool) error {
	w, err := c.claimed(machine, workID)
	if err != nil {
		return err
	}
	if failed {
		c.finish(w, outcome{state: StateFailed})
		return nil
	}
	c.mu.Lock()
	var refs []kb.MeaningRef
	for _, h := range hits {
		p, ok := w.passages[h.Ref]
		if !ok || math.IsNaN(h.Relevance) || h.Relevance < minRelevance {
			continue
		}
		p.Relevance = min(h.Relevance, 1)
		refs = append(refs, p)
	}
	c.mu.Unlock()
	c.finish(w, outcome{state: StateOK, refs: refs})
	return nil
}

func (c *Coordinator) claimed(machine int64, workID string) (*work, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	w := c.works[workID]
	if w == nil || w.machine != machine || w.finished || c.now().After(w.deadline) {
		return nil, ErrWorkNotFound
	}
	return w, nil
}

func (c *Coordinator) finish(w *work, out outcome) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if w.finished {
		return
	}
	w.finished = true
	w.done <- out
}

func newID() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("kbmeaning: id: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}
