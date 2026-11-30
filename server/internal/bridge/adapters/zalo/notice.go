package zalo

import (
	"context"
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
	"time"

	"app.local/server/internal/bridge"
)

// A notice is a line Zalo itself writes into a conversation (somebody pinned a message,
// made a note...). It comes as a text message whose content is an object with this
// action (seen on a real account 30/11/2026). Its params hold the sentence as a template
// (msg, by language) and who fills it (highLightsV2). The shape inside params, and of the
// pin actions below, is the one other Zalo clients read: not yet seen here, so anything
// that does not match it leaves the notice a plain line of text.
const actionNotice = "msginfo.actionlist"

// actionJumpToMessage is the action of a notice about a message: its data names it.
const actionJumpToMessage = "action.groupchat.jump.msg"

// noticeTextMax bounds the text of a notice, in bytes.
const noticeTextMax = 1024

// noticePinAge is how old a notice may be to still change what is pinned: the listener
// repeats old messages after a restart, when the message may have been unpinned since.
const noticePinAge = 10 * time.Minute

// maxPinTopics bounds the pins whose message the adapter remembers, per account.
const maxPinTopics = 2048

// topicPinnedMessage is the type of a board topic that pins a message (others are
// notes and polls).
const topicPinnedMessage = "2"

// Types of the pin events: a group's is a name, a 1-1 chat's a number of zca-js's
// FriendEventType.
const (
	groupPinNew     = "new_pin_topic"
	groupPinRemoved = "unpin_topic"
	friendPinGone   = "10"
	friendPinNew    = "11"
)

// noticeSlot is a place in a notice's template, such as %1$s.
var noticeSlot = regexp.MustCompile(`%([0-9]{1,2})\$s`)

// notice is the part of a notice's content the adapter reads.
type notice struct {
	title    string
	template string
	names    []string
	actions  []noticeAction
}

type noticeAction struct {
	ActionType looseString     `json:"actionType"`
	ActionData json.RawMessage `json:"actionData"`
}

// pinnedMessage names a message in a notice or a pin event: its id and its client id.
type pinnedMessage struct {
	GlobalMsgID looseString `json:"global_msg_id"`
	ClientMsgID looseString `json:"client_msg_id"`
}

// readNotice reads the notice of a message; ok is false when it is not one. Each part
// is read on its own, so one of another shape does not lose the rest.
func readNotice(ev wireEvent) (notice, bool) {
	if string(ev.MsgType) != msgTypeText {
		return notice{}, false
	}
	var content struct {
		Action string          `json:"action"`
		Title  json.RawMessage `json:"title"`
		Params json.RawMessage `json:"params"`
	}
	if json.Unmarshal(ev.Content, &content) != nil || content.Action != actionNotice {
		return notice{}, false
	}
	var n notice
	_ = json.Unmarshal(content.Title, &n.title)
	var params map[string]json.RawMessage
	_ = json.Unmarshal(unquoted(content.Params), &params)
	var byLanguage struct {
		VI string `json:"vi"`
		EN string `json:"en"`
	}
	if json.Unmarshal(unquoted(params["msg"]), &byLanguage) == nil {
		n.template = byLanguage.VI
		if n.template == "" {
			n.template = byLanguage.EN
		}
	} else {
		_ = json.Unmarshal(params["msg"], &n.template)
	}
	var people []struct {
		Name string `json:"dpn"`
	}
	if json.Unmarshal(unquoted(params["highLightsV2"]), &people) == nil {
		for _, p := range people {
			n.names = append(n.names, p.Name)
		}
	}
	_ = json.Unmarshal(unquoted(params["actions"]), &n.actions)
	return n, true
}

// text is the sentence of the notice: the template filled in, or the title Zalo wrote
// when a place of the template has nothing to fill it. "" when there is neither.
func (n notice) text() string {
	complete := true
	filled := noticeSlot.ReplaceAllStringFunc(n.template, func(slot string) string {
		i, err := strconv.Atoi(noticeSlot.FindStringSubmatch(slot)[1])
		if err != nil || i < 1 || i > len(n.names) || n.names[i-1] == "" {
			complete = false
			return ""
		}
		return n.names[i-1]
	})
	if title := oneLine(n.title, noticeTextMax); title != "" && (!complete || filled == "") {
		return title
	}
	return oneLine(filled, noticeTextMax)
}

// pin is the message the notice says was pinned or unpinned; ok is false for a notice
// about something else. What happened is read from the template, never from the filled
// sentence, where a name or a quoted message could say anything.
func (n notice) pin() (msg pinnedMessage, pinned, ok bool) {
	words := strings.ToLower(n.template)
	switch {
	case strings.Contains(words, "bỏ ghim"), strings.Contains(words, "gỡ ghim"), strings.Contains(words, "unpin"):
	case strings.Contains(words, "ghim"), strings.Contains(words, "pinned"):
		pinned = true
	default:
		return pinnedMessage{}, false, false
	}
	for _, a := range n.actions {
		if string(a.ActionType) != actionJumpToMessage || json.Unmarshal(unquoted(a.ActionData), &msg) != nil {
			continue
		}
		return msg, pinned, true
	}
	return pinnedMessage{}, false, false
}

// actionTypes are the kinds of a notice's actions, printable in a log.
func (n notice) actionTypes() []string {
	var out []string
	for _, a := range n.actions[:min(len(n.actions), 5)] {
		out = append(out, safeCode(strings.ReplaceAll(string(a.ActionType), ".", "_")))
	}
	return out
}

// messageOf is the id of the message p names: its own, or that of the message heard
// with its client id. "" when neither is known. Ids of 0 count as absent.
func (h *heardAccount) messageOf(p pinnedMessage) string {
	if id := string(p.GlobalMsgID); messageID.MatchString(id) && strings.Trim(id, "0") != "" {
		return id
	}
	if cli := string(p.ClientMsgID); strings.Trim(cli, "0") != "" {
		return h.messageByClientID(cli)
	}
	return ""
}

// withNotice makes the notice of a pin Chat's own line about the pinned message, its
// text kept for when Chat does not have that message. It returns the pin or unpin the
// notice tells, nil when there is none or it is too old to act on.
func (a *Adapter) withNotice(m *bridge.Message, ev wireEvent, heard *heardAccount) *bridge.PinChange {
	n, ok := readNotice(ev)
	if !ok {
		return nil
	}
	target, pinned, isPin := n.pin()
	id := ""
	if isPin {
		id = heard.messageOf(target)
	}
	a.logger.Info("zalo notice", "actions", n.actionTypes(), "pin", isPin, "pinned", pinned, "message_known", id != "")
	if id == "" {
		return nil
	}
	if pinned && m.Text != labelUnsupported {
		m.Service = &bridge.ServiceAction{Kind: bridge.ServiceMessagePinned, MessageID: id, Fallback: m.Text}
		m.Text, m.Media, m.Entities = "", nil, nil
	}
	if a.now().Sub(m.Date) > noticePinAge {
		return nil
	}
	return &bridge.PinChange{Conversation: m.Conversation, IDs: []string{id}, Pinned: pinned}
}

// pinEvent is a group_event or friend_event of the listener, as far as pins go.
type pinEvent struct {
	Type     looseString     `json:"type"`
	ThreadID looseString     `json:"threadId"`
	Data     json.RawMessage `json:"data"`
}

// mapPinEvent reads the pin or unpin of a message from a group_event (group) or a
// friend_event; ok is false for any other event. An unpin may name only the topic that
// pinned the message: it is then found among the pins heard.
func mapPinEvent(raw json.RawMessage, group bool, heard *heardAccount) (bridge.PinChange, bool) {
	var ev pinEvent
	if json.Unmarshal(raw, &ev) != nil || !accountUID.MatchString(string(ev.ThreadID)) {
		return bridge.PinChange{}, false
	}
	conv, added, removed := string(ev.ThreadID), friendPinNew, friendPinGone
	if group {
		conv, added, removed = groupConv(conv), groupPinNew, groupPinRemoved
	}
	kind := string(ev.Type)
	if kind != added && kind != removed {
		return bridge.PinChange{}, false
	}
	var data struct {
		Topic struct {
			ID        looseString     `json:"id"`
			TopicID   looseString     `json:"topicId"`
			Type      looseString     `json:"type"`
			TopicType looseString     `json:"topicType"`
			Params    json.RawMessage `json:"params"`
		} `json:"topic"`
	}
	if json.Unmarshal(ev.Data, &data) != nil {
		return bridge.PinChange{}, false
	}
	topic, topicType := string(data.Topic.ID), string(data.Topic.Type)
	if topic == "" {
		topic = string(data.Topic.TopicID)
	}
	if topicType == "" {
		topicType = string(data.Topic.TopicType)
	}
	if topicType != topicPinnedMessage {
		return bridge.PinChange{}, false
	}
	var target pinnedMessage
	_ = json.Unmarshal(unquoted(data.Topic.Params), &target)
	id := heard.messageOf(target)
	key := conv + "/" + topic
	if id == "" {
		id = heard.pinTopic(key)
	} else if topic != "" {
		heard.rememberPinTopic(key, id)
	}
	if id == "" {
		return bridge.PinChange{}, false
	}
	return bridge.PinChange{Conversation: conv, IDs: []string{id}, Pinned: kind == added}, true
}

// rememberPinTopic keeps which message a board topic pins.
func (h *heardAccount) rememberPinTopic(key, msgID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.pinTopics == nil {
		h.pinTopics = newBoundedIDMap(maxPinTopics)
	}
	h.pinTopics.put(key, msgID)
}

// pinTopic is the message a board topic pins, "" when its pin was not heard here.
func (h *heardAccount) pinTopic(key string) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.pinTopics == nil {
		return ""
	}
	return h.pinTopics.vals[key]
}

// deliverPin hands the engine a message pinned or unpinned in Zalo.
func (a *Adapter) deliverPin(ctx context.Context, heard *heardAccount, ev wireEvent, out chan<- bridge.Event) error {
	pc, ok := mapPinEvent(ev.Payload, ev.Name == "group_event", heard)
	if !ok {
		return nil
	}
	a.logger.Info("zalo pin event", "pinned", pc.Pinned)
	select {
	case <-ctx.Done():
		return ctx.Err()
	case out <- bridge.Event{Pin: &pc}:
		return nil
	}
}

var _ bridge.PinReader = (*Adapter)(nil)

// ListPinned implements bridge.PinReader. Zalo's list of pins is not read: pins come in
// as they happen, so one made while nothing listened is not in Chat.
func (a *Adapter) ListPinned(context.Context, bridge.Account, string) ([]string, error) {
	return nil, nil
}
