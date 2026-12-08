package zalo

import (
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strings"
	"sync"
	"time"

	"app.local/server/internal/bridge"
)

// Bounds of what one account remembers about its sends. A RandomID the engine
// repeats later than maxSentAge, or after maxSendAttempts newer ones, is no
// longer recognised by this process.
const (
	maxSendAttempts = 512
	maxOwnHeard     = 512
	maxSentAge      = 24 * time.Hour
	maxTextsPerTry  = 8
	maxProvenPeers  = 200
	// talkedRecently is how long after its newest message Chat copied a 1-1
	// conversation still counts as one the owner talks in.
	talkedRecently = 30 * 24 * time.Hour
	zaloClockSlack = time.Minute // Zalo's times against this machine's clock
)

// textHash stands for a text in memory: matching needs equality only.
//
// The scheme is shared with the sidecar (src/history.mjs, textHash), which
// hands back the texts of a history page this way: SHA-256 of the text's
// UTF-8 bytes exactly as Zalo gave them (no trimming or normalisation), as
// lowercase hex on the wire.
type textHash [sha256.Size]byte

func hashText(s string) textHash { return sha256.Sum256([]byte(s)) }

// parseTextHash reads a hash the sidecar sent; false when it is not one.
func parseTextHash(s string) (textHash, bool) {
	var h textHash
	if len(s) != hex.EncodedLen(len(h)) || strings.ToLower(s) != s {
		return h, false
	}
	if _, err := hex.Decode(h[:], []byte(s)); err != nil {
		return h, false
	}
	return h, true
}

// sendAttempt is what this process knows about one RandomID.
type sendAttempt struct {
	conv string
	// texts are every text tried under the RandomID: the engine reads the
	// message anew for each try, so an edit in Chat can change it.
	texts []textHash
	// lower is the earliest Zalo's copy of an earlier try can be dated.
	lower   time.Time
	lastTry time.Time // zero: never tried by this process
	created time.Time
	ref     *bridge.SentRef // set once the message is known to exist
}

// ownMessage is a text message of the owner: heard live or read in a history page.
type ownMessage struct {
	conv string
	text textHash
	id   string
	date time.Time
}

// sentLog is, for one account, the RandomIDs this process tried or checked
// and the owner's own text messages it heard, so a repeated RandomID is
// answered with the message that already exists instead of a second one.
type sentLog struct {
	mu       sync.Mutex
	now      func() time.Time
	attempts map[int64]*sendAttempt
	order    []int64 // RandomIDs, oldest first
	own      []ownMessage
	ownAt    []time.Time      // when each of own was heard
	claimed  map[string]int64 // message id -> the RandomID it answers
}

func newSentLog(now func() time.Time) *sentLog {
	return &sentLog{now: now, attempts: map[int64]*sendAttempt{}, claimed: map[string]int64{}}
}

// lookup returns a copy of what is known about rid.
func (l *sentLog) lookup(rid int64) (sendAttempt, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.prune()
	a := l.attempts[rid]
	if a == nil {
		return sendAttempt{}, false
	}
	return *a, true
}

// open records rid with the earliest time an earlier try's message may be
// dated, unless it is known already; either way text joins the texts tried.
func (l *sentLog) open(rid int64, conv string, text textHash, lower time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.attemptFor(rid, conv, lower).addText(text)
}

// tried records that rid is being sent now with text.
func (l *sentLog) tried(rid int64, conv string, text textHash) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	a := l.attemptFor(rid, conv, now.Add(-zaloClockSlack))
	a.addText(text)
	a.lastTry = now
}

// attemptFor returns the attempt of rid, creating it with the given lower bound.
func (l *sentLog) attemptFor(rid int64, conv string, lower time.Time) *sendAttempt {
	if a := l.attempts[rid]; a != nil {
		return a
	}
	l.prune()
	if len(l.order) >= maxSendAttempts {
		l.drop(l.order[0])
	}
	a := &sendAttempt{conv: conv, lower: lower, created: l.now()}
	l.attempts[rid] = a
	l.order = append(l.order, rid)
	return a
}

func (a *sendAttempt) addText(text textHash) {
	if !slices.Contains(a.texts, text) && len(a.texts) < maxTextsPerTry {
		a.texts = append(a.texts, text)
	}
}

// settle records the message rid created.
func (l *sentLog) settle(rid int64, ref bridge.SentRef) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if a := l.attempts[rid]; a != nil {
		a.ref = &ref
		for _, id := range ref.IDs {
			l.claimed[id] = rid
		}
	}
}

// forget drops rid: Zalo said no message was created.
func (l *sentLog) forget(rid int64) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.drop(rid)
}

// heard keeps one of the owner's own text messages heard live.
func (l *sentLog) heard(m ownMessage) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.prune()
	if len(l.own) >= maxOwnHeard {
		l.own, l.ownAt = l.own[1:], l.ownAt[1:]
	}
	l.own = append(l.own, m)
	l.ownAt = append(l.ownAt, l.now())
}

// claimHeard looks for rid's message among the messages heard live.
func (l *sentLog) claimHeard(rid int64) (bridge.SentRef, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.claim(rid, l.own)
}

// claimAmong looks for rid's message among candidates (a history page).
func (l *sentLog) claimAmong(rid int64, candidates []ownMessage) (bridge.SentRef, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.claim(rid, candidates)
}

// claim takes the earliest candidate of rid's conversation with one of its
// texts, dated no earlier than its lower bound and not the answer of another
// RandomID, as the message rid created.
func (l *sentLog) claim(rid int64, candidates []ownMessage) (bridge.SentRef, bool) {
	a := l.attempts[rid]
	if a == nil {
		return bridge.SentRef{}, false
	}
	var best *ownMessage
	for i := range candidates {
		c := &candidates[i]
		if c.conv != a.conv || !slices.Contains(a.texts, c.text) || c.date.Before(a.lower) {
			continue
		}
		if other, ok := l.claimed[c.id]; ok && other != rid {
			continue
		}
		if best == nil || c.date.Before(best.date) {
			best = c
		}
	}
	if best == nil {
		return bridge.SentRef{}, false
	}
	ref := bridge.SentRef{IDs: []string{best.id}, Date: best.date}
	a.ref = &ref
	l.claimed[best.id] = rid
	return ref, true
}

// drop removes rid and the claim of its message.
func (l *sentLog) drop(rid int64) {
	if a := l.attempts[rid]; a != nil && a.ref != nil {
		for _, id := range a.ref.IDs {
			if l.claimed[id] == rid {
				delete(l.claimed, id)
			}
		}
	}
	delete(l.attempts, rid)
	if i := slices.Index(l.order, rid); i >= 0 {
		l.order = slices.Delete(l.order, i, i+1)
	}
}

// prune drops what is older than maxSentAge.
func (l *sentLog) prune() {
	cutoff := l.now().Add(-maxSentAge)
	for len(l.order) > 0 && l.attempts[l.order[0]].created.Before(cutoff) {
		l.drop(l.order[0])
	}
	for len(l.ownAt) > 0 && l.ownAt[0].Before(cutoff) {
		l.own, l.ownAt = l.own[1:], l.ownAt[1:]
	}
}
