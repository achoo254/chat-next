package zalo

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"

	"app.local/server/internal/bridge"
)

// zaloSim plays the sidecar and Zalo behind it for sending: it keeps the
// messages Zalo holds, answers send and history with latency, echoes the
// owner's messages on the listener, and can lose answers, lose requests or
// drop the listener.
type zaloSim struct {
	t       *testing.T
	latency time.Duration

	mu          sync.Mutex
	messages    []simMessage // what Zalo holds, oldest first
	nextID      int
	sendTimes   []time.Time // when each send command arrived
	histories   int
	dropAnswers int               // the next sends create the message but are not answered
	loseSends   int               // the next sends create nothing and are not answered
	failNext    string            // the next send is answered with this send_error code
	listenerOff bool              // no echo; history answers listener_down
	historyFail string            // history answers failed with this reason ("" for none)
	pageSize    int               // messages in a history page (all chats)
	chunks      map[string][]byte // file bytes received, by command id
	failOn      map[int]string    // send_media number n (from 1) is answered with this send_error code
	mediaSends  []command         // send_media commands, in order
	reacts      []command         // react commands, in order
	reactFail   string            // the next react is answered with this send_error code
	undos       []command         // undo commands, in order
	undoFail    string            // the next undo is answered with this send_error code
	undoZalo    string            // and with this Zalo code
	sendCmds    []command         // send commands, in order
	groupInfos  []command         // group_info commands, in order
	groups      map[string]string // name of each group Zalo knows, by group id
	ownName     string            // the account's own display name; "!fail" answers own_profile_error
	// pollCmd, when set, answers the poll commands (poll_read, poll_vote, poll_lock, poll_create).
	pollCmd func(p *fakeProcess, c command)
}

// simKey is the conversation a command names: the person's id, or the group's conversation.
func simKey(to string, group bool) string {
	if group {
		return groupConv(to)
	}
	return to
}

type simMessage struct {
	id   string
	peer string
	self bool
	text string // a file: its name
	at   time.Time
	file []byte // the bytes of a photo or file; nil for text
}

const simOwner = "999"

func newZaloSim(t *testing.T) *zaloSim {
	return &zaloSim{t: t, latency: 10 * time.Millisecond, nextID: 5000, pageSize: 50, chunks: map[string][]byte{}}
}

// seed puts a message into Zalo before the test starts.
func (z *zaloSim) seed(peer string, self bool, text string, at time.Time) {
	z.mu.Lock()
	defer z.mu.Unlock()
	z.nextID++
	z.messages = append(z.messages, simMessage{id: fmt.Sprint(z.nextID), peer: peer, self: self, text: text, at: at})
}

// created counts the owner's messages Zalo holds with text.
func (z *zaloSim) created(text string) int {
	z.mu.Lock()
	defer z.mu.Unlock()
	n := 0
	for _, m := range z.messages {
		if m.self && m.text == text {
			n++
		}
	}
	return n
}

func (z *zaloSim) sends() int {
	z.mu.Lock()
	defer z.mu.Unlock()
	return len(z.sendTimes)
}

func (z *zaloSim) historyReads() int {
	z.mu.Lock()
	defer z.mu.Unlock()
	return z.histories
}

func (z *zaloSim) set(f func(z *zaloSim)) {
	z.mu.Lock()
	defer z.mu.Unlock()
	f(z)
}

// script is the fakeRunner script: login, a first message from peer 500 (so
// the account talks with 500), then commands until stdin closes.
func (z *zaloSim) script(p *fakeProcess) {
	p.emit(readyLine)
	select {
	case <-p.commands: // login_session
	case <-p.stdinClosed:
		return
	}
	p.emit(accountLine)
	p.emit(connectedLine)
	p.emit(`{"ev":"message","thread":"user","self":false,"msgType":"webchat","content":"chào","msgId":"4000","cliMsgId":"77","uidFrom":"500","idTo":"0","dName":"Lan","ts":"1763700000000"}`)
	for {
		var line string
		select {
		case line = <-p.commands:
		case <-p.stdinClosed:
			return
		}
		var c command
		if err := json.Unmarshal([]byte(line), &c); err != nil {
			z.t.Errorf("sidecar got a bad command line")
			return
		}
		time.Sleep(z.latency)
		switch c.Cmd {
		case cmdSend:
			z.send(p, c)
		case cmdHistory:
			z.history(p, c)
		case cmdFileChunk:
			z.chunk(c)
		case cmdSendMedia:
			z.sendMedia(p, c)
		case cmdUndo:
			z.mu.Lock()
			z.undos = append(z.undos, c)
			fail, zaloCode := z.undoFail, z.undoZalo
			z.undoFail, z.undoZalo = "", ""
			z.mu.Unlock()
			if fail != "" {
				p.emit(fmt.Sprintf(`{"ev":"send_error","id":%q,"code":%q,"zaloCode":%q}`, c.ID, fail, zaloCode))
			} else {
				p.emit(fmt.Sprintf(`{"ev":"undone","id":%q}`, c.ID))
			}
		case cmdPollRead, cmdPollVote, cmdPollLock, cmdPollCreate:
			z.mu.Lock()
			handle := z.pollCmd
			z.mu.Unlock()
			if handle != nil {
				handle(p, c)
			}
		case cmdGroupInfo:
			z.mu.Lock()
			z.groupInfos = append(z.groupInfos, c)
			found := map[string]groupWire{}
			for _, id := range c.Groups {
				if name, ok := z.groups[id]; ok {
					found[id] = groupWire{Name: name, About: "mô tả " + name, Avatar: "https://s120-ava-grp-talk.zadn.vn/" + id + ".jpg"}
				}
			}
			z.mu.Unlock()
			body, _ := json.Marshal(map[string]any{"ev": evGroupInfo, "id": c.ID, "groups": found})
			p.emit(string(body))
		case cmdOwnProfile:
			z.mu.Lock()
			name := z.ownName
			z.mu.Unlock()
			if name == "!fail" {
				p.emit(fmt.Sprintf(`{"ev":%q,"id":%q}`, evOwnProfileError, c.ID))
			} else {
				body, _ := json.Marshal(map[string]any{"ev": evOwnProfile, "id": c.ID, "displayName": name})
				p.emit(string(body))
			}
		case cmdReact:
			z.mu.Lock()
			z.reacts = append(z.reacts, c)
			fail := z.reactFail
			z.reactFail = ""
			z.mu.Unlock()
			if fail != "" {
				p.emit(fmt.Sprintf(`{"ev":"send_error","id":%q,"code":%q}`, c.ID, fail))
			} else {
				p.emit(fmt.Sprintf(`{"ev":"reacted","id":%q}`, c.ID))
			}
		}
	}
}

func (z *zaloSim) send(p *fakeProcess, c command) {
	z.mu.Lock()
	z.sendTimes = append(z.sendTimes, time.Now())
	z.sendCmds = append(z.sendCmds, c)
	if z.failNext != "" {
		code := z.failNext
		z.failNext = ""
		z.mu.Unlock()
		p.emit(fmt.Sprintf(`{"ev":"send_error","id":%q,"code":%q,"zaloCode":114}`, c.ID, code))
		return
	}
	if z.loseSends > 0 {
		z.loseSends--
		z.mu.Unlock()
		return
	}
	z.nextID++
	m := simMessage{id: fmt.Sprint(z.nextID), peer: simKey(c.To, c.Group), self: true, text: c.Text, at: time.Now()}
	z.messages = append(z.messages, m)
	answer := z.dropAnswers == 0
	if !answer {
		z.dropAnswers--
	}
	echo := !z.listenerOff
	z.mu.Unlock()
	if echo { // the listener's echo often comes before the HTTP answer
		content, _ := json.Marshal(m.text)
		if c.Group {
			p.emit(fmt.Sprintf(`{"ev":"message","thread":"group","groupId":%q,"groupName":"Nhóm","self":true,"msgType":"webchat","content":%s,"msgId":%q,"uidFrom":%q,"idTo":%q,"ts":%d}`,
				c.To, content, m.id, simOwner, c.To, m.at.UnixMilli()))
		} else {
			p.emit(fmt.Sprintf(`{"ev":"message","thread":"user","self":true,"msgType":"webchat","content":%s,"msgId":%q,"uidFrom":%q,"idTo":%q,"ts":%d}`,
				content, m.id, simOwner, m.peer, m.at.UnixMilli()))
		}
	}
	if answer {
		p.emit(fmt.Sprintf(`{"ev":"sent","id":%q,"msgId":%q,"ts":%d}`, c.ID, m.id, m.at.UnixMilli()))
	}
}

func (z *zaloSim) history(p *fakeProcess, c command) {
	z.mu.Lock()
	z.histories++
	if z.listenerOff {
		z.mu.Unlock()
		p.emit(fmt.Sprintf(`{"ev":"history_error","id":%q,"code":"listener_down"}`, c.ID))
		return
	}
	if z.historyFail != "" {
		reason := z.historyFail
		z.mu.Unlock()
		p.emit(fmt.Sprintf(`{"ev":"history_error","id":%q,"code":"failed","reason":%q}`, c.ID, reason))
		return
	}
	key := simKey(c.Peer, c.Group)
	page := z.messages[max(0, len(z.messages)-z.pageSize):]
	if c.Group { // a group's page is the group's own
		page = nil
		for _, m := range z.messages {
			if m.peer == key {
				page = append(page, m)
			}
		}
	}
	type out struct {
		Self     bool   `json:"self"`
		MsgType  string `json:"msgType"`
		TextHash string `json:"textHash"`
		MsgID    string `json:"msgId"`
		TS       int64  `json:"ts"`
	}
	var oldest int64
	var mine []out
	for _, m := range page {
		if oldest == 0 || m.at.UnixMilli() < oldest {
			oldest = m.at.UnixMilli()
		}
		if m.peer == key && m.file != nil {
			mine = append(mine, out{Self: m.self, MsgType: "share.file", MsgID: m.id, TS: m.at.UnixMilli()})
		} else if m.peer == key {
			h := hashText(m.text)
			mine = append(mine, out{Self: m.self, MsgType: msgTypeText, TextHash: hex.EncodeToString(h[:]), MsgID: m.id, TS: m.at.UnixMilli()})
		}
	}
	z.mu.Unlock()
	body, _ := json.Marshal(map[string]any{"ev": evHistory, "id": c.ID, "count": len(page), "oldestTs": oldest, "messages": mine})
	p.emit(string(body))
}

// simAccount runs Subscribe for testAccount against the simulation until the
// test ends and returns once the account talks with peer 500. The engine's
// side of the event channel is read by drain unless hold is set: then nothing
// reads it, as when the engine is busy sending.
func simAccount(t *testing.T, z *zaloSim, hold bool) (*Adapter, *recordingHandler, *fakeRunner) {
	t.Helper()
	r := &fakeRunner{script: z.script}
	a, h := newTestAdapter(t, r)
	a.timing.sendGap = 20 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	out := make(chan bridge.Event)
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = a.Subscribe(ctx, testAccount, out)
	}()
	if hold {
		// The first message is read so the account knows peer 500; later ones wait.
		<-out
	} else {
		go func() {
			for {
				select {
				case <-out:
				case <-done:
					return
				}
			}
		}()
	}
	t.Cleanup(func() {
		cancel()
		<-done
	})
	eventually(t, "the account hears peer 500", func() bool { return a.heardFor(testAccount.ID).knows("500") })
	return a, h, r
}

// chunk keeps a piece of the file of a send_media command.
func (z *zaloSim) chunk(c command) {
	data, err := base64.StdEncoding.DecodeString(c.Data)
	if err != nil {
		z.t.Errorf("file_chunk is not base64")
		return
	}
	z.mu.Lock()
	defer z.mu.Unlock()
	z.chunks[c.ID] = append(z.chunks[c.ID], data...)
}

// sendMedia plays send_media like send: the file the chunks carried becomes the
// owner's message, unless the next send is to fail, be lost or go unanswered.
func (z *zaloSim) sendMedia(p *fakeProcess, c command) {
	z.mu.Lock()
	z.sendTimes = append(z.sendTimes, time.Now())
	z.mediaSends = append(z.mediaSends, c)
	data := z.chunks[c.ID]
	delete(z.chunks, c.ID)
	if code, ok := z.failOn[len(z.mediaSends)]; ok && z.failNext == "" {
		z.failNext = code
	}
	if int64(len(data)) != c.Size {
		z.mu.Unlock()
		p.emit(fmt.Sprintf(`{"ev":"send_error","id":%q,"code":"bad_request"}`, c.ID))
		return
	}
	if z.failNext != "" {
		code := z.failNext
		z.failNext = ""
		z.mu.Unlock()
		p.emit(fmt.Sprintf(`{"ev":"send_error","id":%q,"code":%q}`, c.ID, code))
		return
	}
	if z.loseSends > 0 {
		z.loseSends--
		z.mu.Unlock()
		return
	}
	z.nextID++
	m := simMessage{id: fmt.Sprint(z.nextID), peer: simKey(c.To, c.Group), self: true, text: c.Name, at: time.Now(), file: append([]byte{}, data...)}
	z.messages = append(z.messages, m)
	answer := z.dropAnswers == 0
	if !answer {
		z.dropAnswers--
	}
	z.mu.Unlock()
	if answer {
		p.emit(fmt.Sprintf(`{"ev":"sent","id":%q,"msgId":%q,"ts":%d}`, c.ID, m.id, m.at.UnixMilli()))
	}
}

// files counts the owner's photos and files Zalo holds named name.
func (z *zaloSim) files(name string) int {
	z.mu.Lock()
	defer z.mu.Unlock()
	n := 0
	for _, m := range z.messages {
		if m.self && m.file != nil && m.text == name {
			n++
		}
	}
	return n
}

// seedFile puts a photo or file of the owner into Zalo before the test starts.
func (z *zaloSim) seedFile(peer, name string, at time.Time) {
	z.mu.Lock()
	defer z.mu.Unlock()
	z.nextID++
	z.messages = append(z.messages, simMessage{id: fmt.Sprint(z.nextID), peer: peer, self: true, text: name, at: at, file: []byte("x")})
}
