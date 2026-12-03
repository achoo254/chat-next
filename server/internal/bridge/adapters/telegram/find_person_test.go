package telegram

import (
	"errors"
	"testing"

	"github.com/gotd/td/tg"

	"app.local/server/internal/bridge"
)

func TestParseHandleReadsUsernamesLinksAndPhoneNumbers(t *testing.T) {
	cases := []struct {
		in              string
		username, phone string
	}{
		{"@some_one", "some_one", ""},
		{"  some_one ", "some_one", ""},
		{"t.me/some_one", "some_one", ""},
		{"https://t.me/some_one/", "some_one", ""},
		{"HTTPS://T.ME/Some_One", "Some_One", ""},
		{"+84 912 345 678", "", "84912345678"},
		{"0912.345.678", "", "84912345678"},
		{"0044 (20) 7946-0958", "", "442079460958"},
		{"+1-202-555-0143", "", "12025550143"},
	}
	for _, c := range cases {
		h, err := parseHandle(c.in)
		if err != nil {
			t.Fatalf("%q: %v", c.in, err)
		}
		if h.username != c.username || h.phone != c.phone {
			t.Errorf("%q: got %+v, want username %q phone %q", c.in, h, c.username, c.phone)
		}
	}
}

func TestParseHandleRefusesWhatIsNeither(t *testing.T) {
	for _, in := range []string{"", "@", "ab", "1abc", "some one", "+84 91", "12+34", "t.me/joinchat/xyz/extra", "@name!"} {
		_, err := parseHandle(in)
		var wrong *bridge.InputError
		if !errors.As(err, &wrong) {
			t.Errorf("%q: got %v, want an input error", in, err)
		}
	}
}

func TestPersonOfIsTheUserTheAnswerNames(t *testing.T) {
	const self = 1
	user := &tg.User{ID: 7, AccessHash: 70, FirstName: "An"}
	p, err := personOf(&tg.ContactsResolvedPeer{Peer: &tg.PeerUser{UserID: 7}, Users: []tg.UserClass{&tg.User{ID: 8}, user}}, self)
	if err != nil || p.ID != "7" || p.Name != "An" {
		t.Fatalf("got %+v, %v", p, err)
	}
	for name, res := range map[string]*tg.ContactsResolvedPeer{
		"a channel":   {Peer: &tg.PeerChannel{ChannelID: 9}},
		"the account": {Peer: &tg.PeerUser{UserID: self}, Users: []tg.UserClass{&tg.User{ID: self, Self: true}}},
		"deleted":     {Peer: &tg.PeerUser{UserID: 5}, Users: []tg.UserClass{&tg.User{ID: 5, Deleted: true}}},
		"not sent":    {Peer: &tg.PeerUser{UserID: 6}},
	} {
		if _, err := personOf(res, self); !errors.Is(err, bridge.ErrNoSuchPerson) {
			t.Errorf("%s: got %v, want ErrNoSuchPerson", name, err)
		}
	}
}
