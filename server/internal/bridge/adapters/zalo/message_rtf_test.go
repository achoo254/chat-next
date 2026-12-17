package zalo

import (
	"fmt"
	"testing"
	"time"
)

func TestMapMessageReadsFormattedText(t *testing.T) {
	// The shape seen on a real account: params is a JSON string, a range may carry several codes.
	line := `{"ev":"message","thread":"user","msgType":"webchat","msgId":"1","uidFrom":"5","idTo":"6","content":{"title":"Chào 👋 buổi thứ 5\nhết","action":"rtf","href":"","description":"","thumb":"","childnumber":0,"type":"","params":"{\"styles\":[{\"start\":5,\"len\":2,\"st\":\"i\"},{\"start\":8,\"len\":9,\"st\":\"b,c_db342e\"},{\"start\":18,\"len\":3,\"st\":\"u\"},{\"start\":10,\"len\":99,\"st\":\"s\"},{\"start\":0,\"len\":4,\"st\":\"f_18\"}],\"ver\":0}"}}`
	m, _, err := mapMessage(mustEvent(t, line), time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if m.Text != "Chào 👋 buổi thứ 5\nhết" {
		t.Fatalf("text = %q", m.Text)
	}
	want := []string{"italic 5 2", "bold 8 9", "underline 18 3"}
	if len(m.Entities) != len(want) {
		t.Fatalf("entities = %+v", m.Entities)
	}
	for i, e := range m.Entities {
		if got := fmt.Sprintf("%s %d %d", e.Kind, e.Offset, e.Length); got != want[i] {
			t.Errorf("entity %d = %s, want %s", i, got, want[i])
		}
	}
}

func TestMapMessageKeepsFormattedTextWithUnreadableStyles(t *testing.T) {
	line := `{"ev":"message","thread":"user","msgType":"webchat","msgId":"1","uidFrom":"5","idTo":"6","content":{"title":"xin chào","action":"rtf","params":"oops"}}`
	m, _, err := mapMessage(mustEvent(t, line), time.Now())
	if err != nil || m.Text != "xin chào" || len(m.Entities) != 0 {
		t.Fatalf("text = %q, entities = %+v, err = %v", m.Text, m.Entities, err)
	}
}
