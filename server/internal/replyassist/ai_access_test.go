package replyassist

import (
	"context"
	"fmt"
	"testing"

	appv1 "app.local/server/gen/app/v1"

	"app.local/server/internal/namemarks"
	"app.local/server/internal/peoplenames"
	"app.local/server/internal/store"
)

// otherChat is the chat AI works on in these tests: none of the people
// but mate is in it.
const otherChat int64 = 1010

// user adds a user of Chat.
func (f *fixture) user(name string) int64 {
	f.t.Helper()
	u, err := f.st.UpsertIdPUser(context.Background(), tenant, store.IdPProfile{Sub: "acc_" + name, PreferredUsername: name, Name: name})
	if err != nil {
		f.t.Fatal(err)
	}
	return u.ID
}

// member changes a membership by SQL.
func (f *fixture) member(chatID, userID int64, set string) {
	f.t.Helper()
	f.exec(`UPDATE chat_members SET `+set+` WHERE chat_id = $1 AND user_id = $2`, chatID, userID)
}

// gone removes a chat as if it never was.
func (f *fixture) gone(chatID int64) {
	f.t.Helper()
	f.exec(`DELETE FROM external_chats WHERE chat_id = $1`, chatID)
	f.exec(`DELETE FROM private_chats WHERE chat_id = $1`, chatID)
	f.exec(`DELETE FROM chat_members WHERE chat_id = $1`, chatID)
	f.exec(`DELETE FROM chats WHERE id = $1`, chatID)
}

// tgAccount is the owner's Telegram account.
func (f *fixture) tgAccount() int64 {
	return int64(f.count(`SELECT id FROM external_accounts WHERE owner_id = $1 AND source = 'telegram'`, f.owner))
}

func (f *fixture) nameable(chatID, id int64) bool {
	f.t.Helper()
	got, err := f.svc.nameableForAI(context.Background(), f.st.Pool(), f.owner, chatID, []int64{id})
	if err != nil {
		f.t.Fatal(err)
	}
	if len(got) > 1 || len(got) == 1 && !got[id] {
		f.t.Fatalf("asked of %d, told of %v", id, got)
	}
	return got[id]
}

func TestWhoAIMayBeToldOf(t *testing.T) {
	// peer is in dmChat and groupChat with the owner, and not in otherChat.
	for name, c := range map[string]struct {
		change func(f *fixture)
		want   bool
	}{
		"both chats shown":        {func(*fixture) {}, true},
		"left the group":          {func(f *fixture) { f.member(groupChat, f.peer, "left_at = now()") }, true},
		"banned from the group":   {func(f *fixture) { f.member(groupChat, f.peer, "banned_at = now()") }, true},
		"private history cleared": {func(f *fixture) { f.member(dmChat, f.owner, "visible_from_seq = 99") }, true},
		"private chat hidden":     {func(f *fixture) { f.member(dmChat, f.owner, "hidden_from_ai = true") }, false},
		"private chat left":       {func(f *fixture) { f.member(dmChat, f.owner, "left_at = now()") }, false},
		"private chat without owner": {func(f *fixture) {
			f.exec(`DELETE FROM chat_members WHERE chat_id = $1 AND user_id = $2`, dmChat, f.owner)
		}, false},
		"private chat deleted": {func(f *fixture) { f.exec(`UPDATE chats SET deleted_at = now() WHERE id = $1`, dmChat) }, false},
		"no private chat":      {func(f *fixture) { f.gone(dmChat) }, true},
		"no private chat, group hidden": {func(f *fixture) {
			f.gone(dmChat)
			f.member(groupChat, f.owner, "hidden_from_ai = true")
		}, false},
		"no private chat, owner left the group": {func(f *fixture) {
			f.gone(dmChat)
			f.member(groupChat, f.owner, "left_at = now()")
		}, false},
		"no private chat, owner banned from the group": {func(f *fixture) {
			f.gone(dmChat)
			f.member(groupChat, f.owner, "banned_at = now()")
		}, false},
		"no private chat, group deleted": {func(f *fixture) {
			f.gone(dmChat)
			f.exec(`UPDATE chats SET deleted_at = now() WHERE id = $1`, groupChat)
		}, false},
		"only the private chat": {func(f *fixture) { f.gone(groupChat) }, true},
		"account erased":        {func(f *fixture) { f.exec(`UPDATE users SET deleted_at = now() WHERE id = $1`, f.peer) }, false},
		"accounts paused": {func(f *fixture) {
			f.exec(`UPDATE external_accounts SET status = 'stopped' WHERE owner_id = $1`, f.owner)
		}, true},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.chat(otherChat, "group", f.tgAccount(), f.owner, f.mate)
			c.change(f)
			if got := f.nameable(otherChat, f.peer); got != c.want {
				t.Fatalf("from another chat: %v, want %v", got, c.want)
			}
			if got := f.nameable(0, f.peer); got != c.want {
				t.Fatalf("with no chat: %v, want %v", got, c.want)
			}
		})
	}
}

func TestWhoAIMayBeToldOfInTheChatItself(t *testing.T) {
	f := newFixture(t)
	f.member(dmChat, f.owner, "hidden_from_ai = true")
	if !f.nameable(groupChat, f.peer) {
		t.Fatal("a member of the chat may be named in it")
	}
	if f.nameable(0, f.peer) || f.nameable(dmChat, f.peer) {
		t.Fatal("their hidden private chat hides them everywhere else")
	}
	f.member(groupChat, f.peer, "left_at = now()")
	if f.nameable(groupChat, f.peer) {
		t.Fatal("no member any more")
	}
}

func TestWhoAIMayBeToldOfWithPlainChats(t *testing.T) {
	f := newFixture(t)
	friend, alone := f.user("friend"), f.user("alone")
	plain := func(id, with int64) {
		f.exec(`INSERT INTO chats (id, tenant_id, type, creator_id) VALUES ($1, $2, 'private', $3)`, id, tenant, f.owner)
		f.exec(`INSERT INTO chat_members (chat_id, user_id) VALUES ($1, $2), ($1, $3)`, id, f.owner, with)
		f.exec(`INSERT INTO private_chats (tenant_id, user_low, user_high, chat_id)
			VALUES ($1, least($2::bigint, $3::bigint), greatest($2::bigint, $3::bigint), $4)`, tenant, f.owner, with, id)
	}
	plain(1020, friend)
	plain(1021, alone)
	f.exec(`INSERT INTO chat_members (chat_id, user_id) VALUES ($1, $2)`, groupChat, friend)
	if !f.nameable(0, friend) {
		t.Fatal("a plain private chat the owner shows hides no one")
	}
	if f.nameable(0, alone) {
		t.Fatal("a plain private chat is no Telegram chat")
	}
	f.member(1020, f.owner, "hidden_from_ai = true")
	if f.nameable(0, friend) {
		t.Fatal("a plain private chat hidden from AI hides the person")
	}
	for name, id := range map[string]int64{"Zalo only": f.zalo, "another account's chat only": f.stranger, "no such user": 1 << 40} {
		if f.nameable(0, id) || f.nameable(zaloChat, id) || f.nameable(foreignChat, id) {
			t.Errorf("%s may be named", name)
		}
	}
	if !f.nameable(0, f.owner) {
		t.Error("the owner may be named")
	}
	if n, err := f.svc.nameableForAI(context.Background(), f.st.Pool(), f.owner, 0, []int64{f.mate, 1 << 40}); err != nil || n.all([]int64{f.mate, 1 << 40}) || !n.all([]int64{f.mate}) || !n.all(nil) {
		t.Errorf("%v, %v", n, err)
	}
}

func TestNames(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	secret := f.user("secret")
	load := func(owner int64) peoplenames.Names {
		t.Helper()
		n, err := peoplenames.Load(ctx, f.st.Pool(), tenant, owner, []int64{f.owner, f.peer, f.mate, f.stranger, secret, f.mate, 1 << 40})
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	f.profile(f.peer)
	f.exec(`UPDATE contact_profiles SET display_name = E'  Chị\tLan  ' WHERE user_id = $1`, f.peer)
	n := load(f.owner)
	for id, want := range map[int64]string{f.owner: namemarks.Owner, f.peer: "Chị Lan", f.mate: "mate",
		f.stranger: "stranger", // a chat in common
		secret:     namemarks.Unknown, 1 << 40: namemarks.Unknown} {
		if n.Of(id) != want {
			t.Errorf("%d is called %q, want %q", id, n.Of(id), want)
		}
	}
	// Another owner neither reads this owner's name for them, nor anyone
	// not related to them.
	other := load(secret)
	if other.Of(f.peer) != namemarks.Unknown || other.Of(f.mate) != namemarks.Unknown || other.Of(secret) != namemarks.Owner {
		t.Errorf("another owner reads %v", other)
	}
	// A person of the owner's bridge account, in no chat any more.
	f.exec(`DELETE FROM chat_members WHERE user_id = $1`, f.mate)
	if got := load(f.owner).Of(f.mate); got != "mate" {
		t.Errorf("a person of the bridge account is called %q", got)
	}
	f.exec(`DELETE FROM external_users WHERE user_id = $1`, f.mate)
	if got := load(f.owner).Of(f.mate); got != namemarks.Unknown {
		t.Errorf("a person nothing relates to the owner is called %q", got)
	}
	f.exec(`UPDATE users SET deleted_at = now() WHERE id = $1`, f.mate)
	if got := load(f.owner).Of(f.mate); got != namemarks.Deleted {
		t.Errorf("a removed person is called %q", got)
	}
}

// mark is the name mark of a person, as stored in an AI summary.
func mark(id int64) string { return fmt.Sprintf("{{u:%d}}", id) }

func (f *fixture) profile(userID int64) *appv1.ContactProfile {
	f.t.Helper()
	p, err := f.svc.UpsertContactProfile(context.Background(), f.owner, &appv1.UpsertContactProfileRequest{
		UserId: userID, Role: appv1.ContactRole_CONTACT_ROLE_COLLEAGUE})
	if err != nil {
		f.t.Fatal(err)
	}
	return p
}

func (f *fixture) hide(chatID int64, hidden bool) {
	f.t.Helper()
	f.exec(`UPDATE chat_members SET hidden_from_ai = $3 WHERE chat_id = $1 AND user_id = $2`, chatID, f.owner, hidden)
}
