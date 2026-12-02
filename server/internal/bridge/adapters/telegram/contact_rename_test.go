package telegram

import (
	"context"
	"errors"
	"testing"

	"app.local/server/internal/bridge"
	"github.com/gotd/td/bin"
	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"
)

// contactsAPI records the contacts.addContact calls as they go over the wire.
type contactsAPI struct {
	got []tg.ContactsAddContactRequest
	err error
}

func (a *contactsAPI) Invoke(_ context.Context, input bin.Encoder, output bin.Decoder) error {
	if _, ok := input.(*tg.ContactsAddContactRequest); !ok {
		return errors.New("unexpected call")
	}
	// What Telegram would read: the request encoded, flags included.
	var b bin.Buffer
	if err := input.Encode(&b); err != nil {
		return err
	}
	var req tg.ContactsAddContactRequest
	if err := req.Decode(&b); err != nil {
		return err
	}
	a.got = append(a.got, req)
	if a.err != nil {
		return a.err
	}
	b.Reset()
	if err := (&tg.Updates{Users: []tg.UserClass{&tg.User{ID: 42, AccessHash: 7, FirstName: req.FirstName, Contact: true}}}).Encode(&b); err != nil {
		return err
	}
	return output.Decode(&b)
}

func TestNamingAContactNeverSharesTheOwnersPhoneNumber(t *testing.T) {
	api := &contactsAPI{}
	if _, err := addContact(context.Background(), tg.NewClient(api), &tg.InputUser{UserID: 42, AccessHash: 7}, "Chị Lan kế toán"); err != nil {
		t.Fatal(err)
	}
	if len(api.got) != 1 {
		t.Fatalf("%d calls, want one", len(api.got))
	}
	req := api.got[0]
	if req.AddPhonePrivacyException {
		t.Fatal("the owner's phone number would be shared with the person")
	}
	if req.Phone != "" || req.LastName != "" || req.FirstName != "Chị Lan kế toán" {
		t.Fatalf("request = %+v; want the whole name as the first name and no phone", req)
	}
	if u, ok := req.ID.(*tg.InputUser); !ok || u.UserID != 42 || u.AccessHash != 7 {
		t.Fatalf("person = %#v, want user 42 by its access hash", req.ID)
	}
}

func TestARefusedContactNameIsNotTriedAgainButAWaitIs(t *testing.T) {
	for _, typ := range []string{"FIRSTNAME_INVALID", "CONTACT_ID_INVALID", "USER_ID_INVALID"} {
		if err := translateContactRename(tgerr.New(400, typ)); !errors.Is(err, bridge.ErrNotAllowed) {
			t.Errorf("%s: %v, want ErrNotAllowed", typ, err)
		}
	}
	var limit *bridge.RateLimitError
	if err := translateContactRename(tgerr.New(420, "FLOOD_WAIT_30")); !errors.As(err, &limit) || limit.RetryAfter.Seconds() != 30 {
		t.Errorf("a flood wait: %v, want a wait of 30s", err)
	}
	if translateContactRename(nil) != nil {
		t.Error("success became an error")
	}
}

func TestAPersonNeverSeenIsUnknownUntilTheirHashIsKnown(t *testing.T) {
	c := &conn{hashes: map[int64]int64{}}
	if _, known := c.userHash(42); known {
		t.Fatal("a person with no access hash is known")
	}
	c.rememberUsers([]tg.UserClass{&tg.User{ID: 42, AccessHash: 7}})
	if h, known := c.userHash(42); !known || h != 7 {
		t.Fatalf("after seeing them: %d, %v", h, known)
	}
}
