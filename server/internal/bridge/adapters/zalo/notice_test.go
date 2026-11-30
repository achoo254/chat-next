package zalo

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"app.local/server/internal/bridge"
)

// noticeLine is a notice as the sidecar forwards it: the fields are those of a real one,
// params being JSON text.
func noticeLine(t *testing.T, id, title string, ts int64, params any) string {
	t.Helper()
	p, err := json.Marshal(params)
	if err != nil {
		t.Fatal(err)
	}
	content, err := json.Marshal(map[string]any{"action": actionNotice, "title": title, "description": "", "href": "", "thumb": "",
		"childnumber": 0, "type": "", "params": string(p)})
	if err != nil {
		t.Fatal(err)
	}
	return fmt.Sprintf(`{"ev":"message","thread":"group","groupId":"900","groupName":"Lớp","self":false,"msgType":"webchat","content":%s,"msgId":%q,"uidFrom":"501","idTo":"900","dName":"Minh","ts":"%d"}`,
		content, id, ts)
}

// pinParams are the params of a notice with this template about the message global (client cli).
func pinParams(template, global, cli string) map[string]any {
	data := fmt.Sprintf(`{"global_msg_id":%q,"client_msg_id":%q}`, global, cli)
	return map[string]any{"msg": map[string]string{"vi": template}, "highLightsV2": []map[string]any{{"dpn": "Minh", "uid": "501"}},
		"actions": []map[string]any{{"actionType": actionJumpToMessage, "actionData": data}}}
}

func TestNoticeText(t *testing.T) {
	names := []map[string]string{{"dpn": "Minh"}, {"dpn": "Họp %1$s"}}
	cases := []struct {
		name, title string
		params      any
		want        string
	}{
		{"filled in", "cũ", map[string]any{"msg": map[string]string{"vi": "%1$s tạo ghi chú %2$s."}, "highLightsV2": names}, "Minh tạo ghi chú Họp %1$s."},
		{"English only", "", map[string]any{"msg": map[string]string{"en": "%1$s joined"}, "highLightsV2": names}, "Minh joined"},
		{"a template that is text", "", map[string]any{"msg": "%1$s đã vào", "highLightsV2": names}, "Minh đã vào"},
		{"a place without a name takes the title", "Minh đã ghim", map[string]any{"msg": map[string]string{"vi": "%1$s đã ghim %3$s"}, "highLightsV2": names}, "Minh đã ghim"},
		{"names of another shape take the title", "Minh đã ghim", map[string]any{"msg": map[string]string{"vi": "%1$s đã ghim"}, "highLightsV2": "x"}, "Minh đã ghim"},
		{"params of another shape", "Thông báo", []int{1}, "Thông báo"},
		{"nothing to show", "", map[string]any{}, labelUnsupported},
	}
	for _, c := range cases {
		m, _, err := mapMessage(mustEvent(t, noticeLine(t, "1", c.title, 1763700000000, c.params)), time.Now())
		if err != nil || m.Text != c.want {
			t.Errorf("%s: text = %q, err = %v, want %q", c.name, m.Text, err, c.want)
		}
	}
}

func TestNoticePinIsReadFromTheTemplateOnly(t *testing.T) {
	cases := []struct {
		template   string
		pinned, ok bool
	}{
		{"%1$s đã ghim một tin nhắn.", true, true},
		{"%1$s đã bỏ ghim một tin nhắn.", false, true},
		{"%1$s unpinned a message.", false, true},
		{"%1$s pinned a message.", true, true},
		{"%1$s đã trả lời %2$s", false, false},
	}
	for _, c := range cases {
		p := pinParams(c.template, "1001", "1")
		p["highLightsV2"] = []map[string]string{{"dpn": "Bỏ ghim"}, {"dpn": "đã ghim"}}
		n, isNotice := readNotice(mustEvent(t, noticeLine(t, "1", "đã ghim", 1763700000000, p)))
		target, pinned, ok := n.pin()
		if !isNotice || pinned != c.pinned || ok != c.ok || (ok && string(target.GlobalMsgID) != "1001") {
			t.Errorf("%s: target = %+v, pinned = %v, ok = %v", c.template, target, pinned, ok)
		}
	}
	// A pinned note or poll is about no message.
	p := pinParams("%1$s đã ghim ghi chú", "", "")
	p["actions"] = []map[string]any{{"actionType": "action.open.grouptopic.detail", "actionData": `{"topicId":"5"}`}}
	n, _ := readNotice(mustEvent(t, noticeLine(t, "1", "", 1763700000000, p)))
	if _, _, ok := n.pin(); ok {
		t.Error("the notice of a pinned note was taken as the pin of a message")
	}
}

func TestSubscribeDeliversPinNotices(t *testing.T) {
	now := time.Now()
	old := now.Add(-time.Hour).UnixMilli()
	lines := []string{accountLine, connectedLine,
		`{"ev":"message","thread":"group","groupId":"900","groupName":"Lớp","self":false,"msgType":"webchat","content":"dặn dò","msgId":"1001","cliMsgId":"77","uidFrom":"501","idTo":"900","dName":"Minh","ts":"1763700000000"}`,
		noticeLine(t, "2001", "", now.UnixMilli(), pinParams("%1$s đã ghim một tin nhắn.", "0", "77")),
		noticeLine(t, "2002", "", now.UnixMilli(), pinParams("%1$s đã bỏ ghim một tin nhắn.", "1001", "77")),
		noticeLine(t, "2003", "", old, pinParams("%1$s đã ghim một tin nhắn.", "1001", "77")),
		`{"ev":"listener","state":"closed","code":1006}`,
	}
	a, _ := newTestAdapter(t, &fakeRunner{script: scriptedSession(t, lines, false)})
	got, _ := runSubscribe(t, a, testAccount)
	if len(got) != 6 {
		t.Fatalf("events = %d, want the message, a pin and an unpin with their lines, and an old line alone", len(got))
	}
	line := got[1].Message
	if line == nil || line.Text != "" || line.Service == nil || line.Service.Kind != bridge.ServiceMessagePinned ||
		line.Service.MessageID != "1001" || line.Service.Fallback != "Minh đã ghim một tin nhắn." || line.From.ID != "501" {
		t.Errorf("pin line = %+v", line)
	}
	if p := got[2].Pin; p == nil || !p.Pinned || p.Conversation != "g900" || fmt.Sprint(p.IDs) != "[1001]" {
		t.Errorf("pin = %+v", p)
	}
	if m := got[3].Message; m == nil || m.Service != nil || m.Text != "Minh đã bỏ ghim một tin nhắn." {
		t.Errorf("unpin line = %+v", m)
	}
	if p := got[4].Pin; p == nil || p.Pinned || fmt.Sprint(p.IDs) != "[1001]" {
		t.Errorf("unpin = %+v", p)
	}
	if m := got[5].Message; m == nil || m.Service == nil {
		t.Errorf("an old notice = %+v, want its line and no pin", got[5])
	}
}

func TestMapPinEvent(t *testing.T) {
	h := newHeardAccount(time.Now)
	steps := []struct {
		name, payload string
		group         bool
		want          string // "" for none
	}{
		{"group pin, params as text", `{"type":"new_pin_topic","threadId":"900","data":{"topic":{"id":"5","type":2,"params":"{\"global_msg_id\":\"1001\",\"client_msg_id\":\"1\"}"}}}`, true, "g900 [1001] true"},
		{"unpin naming the topic only", `{"type":"unpin_topic","threadId":"900","data":{"topic":{"topicId":"5","topicType":2}}}`, true, "g900 [1001] false"},
		{"the same topic id in another group", `{"type":"unpin_topic","threadId":"901","data":{"topic":{"topicId":"5","topicType":2}}}`, true, ""},
		{"a note", `{"type":"new_pin_topic","threadId":"900","data":{"topic":{"id":"6","type":0,"params":"{\"global_msg_id\":\"1002\"}"}}}`, true, ""},
		{"another group event", `{"type":"join","threadId":"900","data":{"groupId":"900"}}`, true, ""},
		{"1-1 pin, params as an object", `{"type":11,"threadId":"500","data":{"topic":{"id":"8","type":2,"params":{"global_msg_id":"1003"}}}}`, false, "500 [1003] true"},
		{"1-1 unpin", `{"type":10,"threadId":"500","data":{"topic":{"topicId":"8","topicType":2}}}`, false, "500 [1003] false"},
		{"a friend event whose data is text", `{"type":0,"threadId":"500","data":"500"}`, false, ""},
		{"no thread", `{"type":11,"threadId":"","data":{}}`, false, ""},
	}
	for _, s := range steps {
		got := ""
		if pc, ok := mapPinEvent(json.RawMessage(s.payload), s.group, h); ok {
			got = fmt.Sprint(pc.Conversation, " ", pc.IDs, " ", pc.Pinned)
		}
		if got != s.want {
			t.Errorf("%s: %q, want %q", s.name, got, s.want)
		}
	}
}
