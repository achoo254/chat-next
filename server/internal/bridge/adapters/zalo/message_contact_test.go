package zalo

import (
	"testing"
	"time"
)

func TestMapMessageReadsContactCard(t *testing.T) {
	line := `{"ev":"message","thread":"user","msgType":"chat.recommended","msgId":"1","uidFrom":"5","idTo":"6","content":{"title":"Minh Tuyến","description":"{\"phone\":\"+84 98 1234567\"}","href":"https://zalo.me/x","thumb":"https://s120-ava-talk.zadn.vn/a/b.jpg","action":"recommened.user","params":"{}"}}`
	m, _, err := mapMessage(mustEvent(t, line), time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if m.Contact == nil || m.Contact.Name != "Minh Tuyến" || m.Contact.Phone != "+84 98 1234567" {
		t.Fatalf("contact = %+v", m.Contact)
	}
	if m.Contact.PhotoRef != avatarRef+"https://s120-ava-talk.zadn.vn/a/b.jpg" {
		t.Errorf("photo ref = %q", m.Contact.PhotoRef)
	}
	if m.Text != "" || len(m.Media) != 0 || len(m.Entities) != 0 {
		t.Errorf("text = %q, media = %+v, entities = %+v", m.Text, m.Media, m.Entities)
	}
}

func TestMapMessageReadsContactCardWithHiddenNumber(t *testing.T) {
	line := `{"ev":"message","thread":"user","msgType":"chat.recommended","msgId":"1","uidFrom":"5","idTo":"6","content":{"title":"Minh Tuyến","description":"","action":"recommened.user"}}`
	m, _, _ := mapMessage(mustEvent(t, line), time.Now())
	if m.Contact == nil || m.Contact.Name != "Minh Tuyến" || m.Contact.Phone != "" || m.Contact.PhotoRef != "" {
		t.Fatalf("contact = %+v", m.Contact)
	}
}

func TestMapMessageKeepsLinkCardsAndOtherCardsAsBefore(t *testing.T) {
	link := `{"ev":"message","thread":"user","msgType":"chat.recommended","msgId":"1","uidFrom":"5","idTo":"6","content":{"title":"Trang","href":"https://a.b/","action":"recommened.link"}}`
	if m, _, _ := mapMessage(mustEvent(t, link), time.Now()); m.Contact != nil || m.Text == "" {
		t.Errorf("link card: contact = %+v, text = %q", m.Contact, m.Text)
	}
	other := `{"ev":"message","thread":"user","msgType":"chat.recommended","msgId":"1","uidFrom":"5","idTo":"6","content":{"title":"Ngân hàng","description":"Bấm để chuyển","action":"recommened.bank"}}`
	if m, _, _ := mapMessage(mustEvent(t, other), time.Now()); m.Contact != nil || m.Text == "" {
		t.Errorf("other card: contact = %+v, text = %q", m.Contact, m.Text)
	}
}
