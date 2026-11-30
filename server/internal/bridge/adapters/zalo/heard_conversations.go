package zalo

import (
	"slices"
	"sync"
	"time"

	"app.local/server/internal/bridge"
)

// Bounds of what one account keeps in memory. The messages kept are only the
// ones a conversation Chat has not copied yet may need: the engine drops a
// message of a conversation it does not know and imports it through Backfill
// once the conversation is listed. Anything evicted before that Backfill is
// lost to Chat (no Zalo history to fetch it again).
const (
	maxHeardConversations = 200
	maxRecentPerConv      = 20
	maxHeardMessages      = 500
	maxRecentAge          = 24 * time.Hour
	maxKeptTextBytes      = 8 << 10
	maxSeenMessageIDs     = 8192
)

// heardAccount is what the listener delivered for one account in this process:
// the conversations, the messages not yet handed to Backfill, and the ids of
// messages already seen (the listener repeats messages after a reconnect).
type heardAccount struct {
	mu       sync.Mutex
	now      func() time.Time
	convs    map[string]*heardConversation
	messages int // kept in all conversations
	seen     *boundedSeenSet
	cli      *boundedIDMap // client id Zalo gave a message, by message id (reacting needs it)
	byCli    *boundedIDMap // message id by client id (a recall from a phone names only the client id)
	// polls is the message that posted each poll heard, by poll id (poll.go); pollWaits the
	// sends waiting for the message of the poll they made.
	polls     *boundedIDMap
	pollWaits map[string]chan string
	// pinTopics is the message each board topic heard pins, by conversation and topic id (notice.go).
	pinTopics *boundedIDMap
	// cloud is the account's own storage conversation, "" until Zalo named it.
	cloud string
}

type heardConversation struct {
	conv     bridge.Conversation
	lastSeen time.Time
	recent   []keptMessage // oldest first
	// consumed is set once Backfill handed the messages over: Chat has the
	// conversation from then on and gets its messages live.
	consumed bool
}

type keptMessage struct {
	msg   bridge.Message
	heard time.Time
}

func newHeardAccount(now func() time.Time) *heardAccount {
	return &heardAccount{now: now, convs: map[string]*heardConversation{}, seen: newBoundedSeenSet(maxSeenMessageIDs), cli: newBoundedIDMap(maxSeenMessageIDs), byCli: newBoundedIDMap(maxSeenMessageIDs)}
}

// firstSighting records a message id and reports whether it is new.
func (h *heardAccount) firstSighting(id string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.seen.add(id)
}

// knows reports whether a conversation was heard (and not evicted since).
func (h *heardAccount) knows(conv string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.convs[conv] != nil
}

// record keeps a message and its conversation. A conversation titled by a
// stand-in (standIn) takes the first real one a later message gives.
func (h *heardAccount) record(conv bridge.Conversation, m bridge.Message) {
	h.mu.Lock()
	defer h.mu.Unlock()
	now := h.now()
	c := h.convs[conv.ID]
	if c == nil {
		if len(h.convs) >= maxHeardConversations {
			h.evictOldestConversation()
		}
		c = &heardConversation{conv: conv}
		h.convs[conv.ID] = c
	} else if standIn(c.conv) && !standIn(conv) {
		c.conv = conv
	}
	c.lastSeen = now
	if c.consumed {
		return
	}
	if len(m.Text) > maxKeptTextBytes {
		m.Text = truncateUTF8(m.Text, maxKeptTextBytes)
	}
	c.recent = append(c.recent, keptMessage{msg: m, heard: now})
	h.messages++
	if len(c.recent) > maxRecentPerConv {
		c.recent = slices.Delete(c.recent, 0, 1)
		h.messages--
	}
	for h.messages > maxHeardMessages {
		h.evictOldestMessage()
	}
}

// peer is the other person of a conversation as last heard, nil when unknown.
func (h *heardAccount) peer(conv string) *bridge.Participant {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.convs[conv]; c != nil {
		return c.conv.Peer
	}
	return nil
}

// forget drops a recalled message from what Backfill would still hand over.
func (h *heardAccount) forget(conv, id string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.convs[conv]
	if c == nil {
		return
	}
	before := len(c.recent)
	c.recent = slices.DeleteFunc(c.recent, func(k keptMessage) bool { return k.msg.ID == id })
	h.messages -= before - len(c.recent)
}

func (h *heardAccount) evictOldestConversation() {
	var oldest string
	var at time.Time
	for id, c := range h.convs {
		if oldest == "" || c.lastSeen.Before(at) {
			oldest, at = id, c.lastSeen
		}
	}
	h.messages -= len(h.convs[oldest].recent)
	delete(h.convs, oldest)
}

func (h *heardAccount) evictOldestMessage() {
	var oldest *heardConversation
	for _, c := range h.convs {
		if len(c.recent) > 0 && (oldest == nil || c.recent[0].heard.Before(oldest.recent[0].heard)) {
			oldest = c
		}
	}
	if oldest == nil {
		h.messages = 0
		return
	}
	oldest.recent = slices.Delete(oldest.recent, 0, 1)
	h.messages--
}

// conversations lists what was heard, the most recently active first. A conversation
// titled by a stand-in (standIn) is left out, so Chat never shows a bare Zalo id as
// the title: its messages stay kept, and it is listed once a message gives the name.
func (h *heardAccount) conversations() []bridge.Conversation {
	h.mu.Lock()
	defer h.mu.Unlock()
	list := make([]*heardConversation, 0, len(h.convs))
	for _, c := range h.convs {
		if standIn(c.conv) {
			continue
		}
		list = append(list, c)
	}
	slices.SortFunc(list, func(x, y *heardConversation) int { return y.lastSeen.Compare(x.lastSeen) })
	out := make([]bridge.Conversation, len(list))
	for i, c := range list {
		out[i] = c.conv
	}
	return out
}

// takeRecent hands over up to limit messages kept for conv, newest first, and
// forgets them all: Backfill is their only reader. Messages older than
// maxRecentAge are not handed over.
func (h *heardAccount) takeRecent(conv string, limit int) []bridge.Message {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.convs[conv]
	if c == nil || limit <= 0 {
		return nil
	}
	cutoff := h.now().Add(-maxRecentAge)
	var out []bridge.Message
	for i := len(c.recent) - 1; i >= 0 && len(out) < limit; i-- {
		if c.recent[i].heard.After(cutoff) {
			out = append(out, c.recent[i].msg)
		}
	}
	h.messages -= len(c.recent)
	c.recent, c.consumed = nil, true
	return out
}

// standIn reports whether a conversation is titled by a stand-in: a 1-1 chat whose
// other side has no name yet, or a group whose name the sidecar could not look up.
func standIn(c bridge.Conversation) bool {
	if c.Kind == bridge.ConvGroup {
		return c.Title == ""
	}
	return c.Peer != nil && c.Peer.NameUnknown
}

// truncateUTF8 cuts s to at most n bytes without splitting a character.
func truncateUTF8(s string, n int) string {
	for n > 0 && n < len(s) && s[n]&0xC0 == 0x80 {
		n--
	}
	return s[:n]
}

// boundedSeenSet remembers the last capacity ids added; the oldest goes first.
type boundedSeenSet struct {
	ids   map[string]struct{}
	order []string // ring of the ids in ids
	next  int
}

func newBoundedSeenSet(capacity int) *boundedSeenSet {
	return &boundedSeenSet{ids: make(map[string]struct{}, capacity), order: make([]string, 0, max(capacity, 1))}
}

// has reports whether id is in the set.
func (s *boundedSeenSet) has(id string) bool {
	_, ok := s.ids[id]
	return ok
}

// add reports whether id was not in the set, and adds it.
func (s *boundedSeenSet) add(id string) bool {
	if _, ok := s.ids[id]; ok {
		return false
	}
	if len(s.order) < cap(s.order) {
		s.order = append(s.order, id)
	} else {
		delete(s.ids, s.order[s.next])
		s.order[s.next] = id
		s.next = (s.next + 1) % len(s.order)
	}
	s.ids[id] = struct{}{}
	return true
}

// boundedIDMap remembers the last capacity pairs added; the oldest goes first.
type boundedIDMap struct {
	vals  map[string]string
	order []string // ring of the keys in vals
	next  int
}

func newBoundedIDMap(capacity int) *boundedIDMap {
	return &boundedIDMap{vals: make(map[string]string, capacity), order: make([]string, 0, max(capacity, 1))}
}

func (m *boundedIDMap) put(key, val string) {
	if _, ok := m.vals[key]; ok {
		m.vals[key] = val
		return
	}
	if len(m.order) < cap(m.order) {
		m.order = append(m.order, key)
	} else {
		delete(m.vals, m.order[m.next])
		m.order[m.next] = key
		m.next = (m.next + 1) % len(m.order)
	}
	m.vals[key] = val
}

// rememberClientID keeps the client id Zalo gave a message.
func (h *heardAccount) rememberClientID(id, cli string) {
	if cli == "" {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.cli.put(id, cli)
	h.byCli.put(cli, id)
}

// clientID is the client id kept for a message, "" when unknown.
func (h *heardAccount) clientID(id string) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.cli.vals[id]
}

// messageByClientID is the id of the message Zalo gave the client id cli, "" when unknown.
func (h *heardAccount) messageByClientID(cli string) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.byCli.vals[cli]
}
