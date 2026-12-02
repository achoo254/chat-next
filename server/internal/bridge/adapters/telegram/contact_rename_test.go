package telegram

import (
	"context"
	"errors"
	"testing"
	"time"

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

func TestAPersonIsFoundByTheirHashOrTheirPrivateChatWithoutReadingTheDialogs(t *testing.T) {
	ctx := context.Background()
	// The dialog list was just read: nothing here may read it again (the connection has no
	// client, so any call to Telegram would panic).
	c := &conn{hashes: map[int64]int64{}, peers: map[string]tg.InputPeerClass{}, dialogsAt: time.Now()}
	if _, err := c.renameTarget(ctx, "", 42); !errors.Is(err, bridge.ErrNotAllowed) {
		t.Fatalf("a person never seen: %v, want ErrNotAllowed", err)
	}
	c.peers["user:42"] = &tg.InputPeerUser{UserID: 42, AccessHash: 9}
	if u, err := c.renameTarget(ctx, "user:42", 42); err != nil || u.AccessHash != 9 {
		t.Fatalf("from the private chat: %+v, %v", u, err)
	}
	if _, err := c.renameTarget(ctx, "user:43", 43); !errors.Is(err, bridge.ErrNotAllowed) {
		t.Fatalf("a private chat whose peer is not known: %v, want ErrNotAllowed", err)
	}
	c.rememberUsers([]tg.UserClass{&tg.User{ID: 43, AccessHash: 7}})
	if u, err := c.renameTarget(ctx, "", 43); err != nil || u.AccessHash != 7 {
		t.Fatalf("after seeing them in a group: %+v, %v", u, err)
	}
}

func TestNamingContactsReadsTheDialogListAtMostOncePerWindow(t *testing.T) {
	c := &conn{}
	if !c.mayReloadDialogs() {
		t.Fatal("a connection that never read the dialogs may not read them")
	}
	if c.mayReloadDialogs() {
		t.Fatal("read the dialogs twice in a row")
	}
	c = &conn{dialogsAt: time.Now().Add(-dialogsReloadGap - time.Second)}
	if !c.mayReloadDialogs() {
		t.Fatal("dialogs read long ago may not be read again")
	}
}

func TestReadingTheDialogsKeepsTheHashesOfGroupMembers(t *testing.T) {
	c := &conn{}
	c.rememberUsers([]tg.UserClass{&tg.User{ID: 43, AccessHash: 7}})
	c.mu.Lock()
	c.mergeHashesLocked(map[int64]int64{44: 8})
	c.mu.Unlock()
	if h, ok := c.userHash(43); !ok || h != 7 {
		t.Fatal("a group member's hash was lost")
	}
	if h, ok := c.userHash(44); !ok || h != 8 {
		t.Fatal("a hash of the dialog list was not kept")
	}
}
