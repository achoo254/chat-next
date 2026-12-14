package chat

import (
	"context"
	"testing"
)

func (h *harness) externalPuppet(owner, chatID int64, name string) int64 {
	h.t.Helper()
	ctx := context.Background()
	id := h.puppet(chatID, name)
	if _, err := h.st.Pool().Exec(ctx, `
		INSERT INTO external_users (account_id, external_user_id, user_id)
		SELECT a.id, $2, $3 FROM external_accounts a WHERE a.owner_id = $1 LIMIT 1
		ON CONFLICT DO NOTHING`, owner, name, id); err != nil {
		h.t.Fatal(err)
	}
	return id
}

func TestSyncMembersFollowsThePuppetsAndNeverTouchesTheOwnerOrChatOnlyMembers(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	owner := h.user("owner")
	chatOnly := h.user("chatonly")
	chatID := h.group(owner, chatOnly)
	h.linkChat(owner, chatID, DirectionIn)
	an := h.externalPuppet(owner, chatID, "an")
	binh := h.externalPuppet(owner, chatID, "binh")
	sync := func(complete bool, members ...ImportedMember) bool {
		var changed bool
		if err := h.importInto(chatID, owner, func(it *ImportTx) error {
			var err error
			changed, err = it.SyncMembers(ctx, members, complete)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		return changed
	}
	role := func(user int64) string {
		var r *string
		if err := h.st.Pool().QueryRow(ctx, `SELECT CASE WHEN left_at IS NULL THEN role END FROM chat_members WHERE chat_id = $1 AND user_id = $2`, chatID, user).Scan(&r); err != nil {
			return "none"
		}
		if r == nil {
			return "left"
		}
		return *r
	}
	if !sync(true, ImportedMember{UserID: an}, ImportedMember{UserID: binh, Admin: true}, ImportedMember{UserID: owner, Admin: true}) {
		t.Fatal("two people joined and nothing changed")
	}
	if role(an) != "member" || role(binh) != "admin" || role(owner) != "owner" {
		t.Fatalf("roles = an %s, binh %s, owner %s", role(an), role(binh), role(owner))
	}
	if sync(true, ImportedMember{UserID: an}, ImportedMember{UserID: binh, Admin: true}) {
		t.Fatal("the same members again reported a change")
	}
	// Bình leaves and An becomes admin; a list that is not the whole group removes nobody
	sync(false, ImportedMember{UserID: an, Admin: true})
	if role(binh) != "admin" || role(an) != "admin" {
		t.Fatalf("a partial list: binh %s, an %s", role(binh), role(an))
	}
	sync(true, ImportedMember{UserID: an, Admin: true})
	if role(binh) != "left" {
		t.Fatalf("Bình = %s after the full list without them", role(binh))
	}
	if role(chatOnly) != "member" || role(owner) != "owner" {
		t.Fatalf("chat-only %s, owner %s: the other app's list must not touch them", role(chatOnly), role(owner))
	}
	// and Bình can join again
	sync(true, ImportedMember{UserID: an, Admin: true}, ImportedMember{UserID: binh})
	if role(binh) != "member" {
		t.Fatalf("Bình after rejoining = %s", role(binh))
	}
	var count int
	if err := h.st.Pool().QueryRow(ctx, `SELECT member_count FROM chats WHERE id = $1`, chatID).Scan(&count); err != nil || count != 4 {
		t.Fatalf("member_count = %d (%v), want owner + chat-only + two people = 4", count, err)
	}
}

func TestSyncMembersTakesTheRestrictionOfAMemberAndLiftsIt(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	owner := h.user("owner")
	chatID := h.group(owner)
	h.linkChat(owner, chatID, DirectionIn)
	an := h.externalPuppet(owner, chatID, "an")
	perms := func() *int32 {
		var p *int32
		if err := h.st.Pool().QueryRow(ctx, `SELECT permissions FROM chat_members WHERE chat_id = $1 AND user_id = $2`, chatID, an).Scan(&p); err != nil {
			t.Fatal(err)
		}
		return p
	}
	sync := func(p *uint32) {
		if err := h.importInto(chatID, owner, func(it *ImportTx) error {
			_, err := it.SyncMembers(ctx, []ImportedMember{{UserID: an, Perms: p}}, false)
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	sendOnly := permSend
	sync(&sendOnly)
	if got := perms(); got == nil || uint32(*got) != permSend {
		t.Fatalf("restriction = %v, want send only", got)
	}
	sync(nil)
	if got := perms(); got != nil {
		t.Fatalf("restriction = %v after the other app lifted it", *got)
	}
}

func TestSyncMembersGivesTheChatToWhoeverCreatedTheGroup(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	owner := h.user("owner")
	chatID := h.group(owner)
	h.linkChat(owner, chatID, DirectionIn)
	an := h.externalPuppet(owner, chatID, "an")
	binh := h.externalPuppet(owner, chatID, "binh")
	sync := func(members ...ImportedMember) {
		if err := h.importInto(chatID, owner, func(it *ImportTx) error {
			_, err := it.SyncMembers(ctx, members, true)
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	role := func(user int64) string {
		var r string
		if err := h.st.Pool().QueryRow(ctx, `SELECT role FROM chat_members WHERE chat_id = $1 AND user_id = $2 AND left_at IS NULL`, chatID, user).Scan(&r); err != nil {
			return "none"
		}
		return r
	}
	// No creator named: the account owner keeps the chat.
	sync(ImportedMember{UserID: owner}, ImportedMember{UserID: an, Admin: true}, ImportedMember{UserID: binh})
	if role(owner) != "owner" || role(an) != "admin" {
		t.Fatalf("without a creator: owner %s, an %s", role(owner), role(an))
	}
	// An created the group and the account owner is a plain member there.
	sync(ImportedMember{UserID: owner}, ImportedMember{UserID: an, Admin: true, Owner: true, OwnerKnown: true}, ImportedMember{UserID: binh, Admin: true, OwnerKnown: true})
	if role(an) != "owner" || role(owner) != "member" || role(binh) != "admin" {
		t.Fatalf("An created it: an %s, owner %s, binh %s", role(an), role(owner), role(binh))
	}
	// The account owner made admin there.
	sync(ImportedMember{UserID: owner, Admin: true}, ImportedMember{UserID: an, Admin: true, Owner: true, OwnerKnown: true}, ImportedMember{UserID: binh})
	if role(owner) != "admin" || role(an) != "owner" || role(binh) != "member" {
		t.Fatalf("owner made admin: owner %s, an %s, binh %s", role(owner), role(an), role(binh))
	}
	// The group passed to the account owner: An gives the chat back.
	sync(ImportedMember{UserID: owner, Admin: true, Owner: true, OwnerKnown: true}, ImportedMember{UserID: an, Admin: true}, ImportedMember{UserID: binh})
	if role(owner) != "owner" || role(an) != "admin" {
		t.Fatalf("handed to the account owner: owner %s, an %s", role(owner), role(an))
	}
	var owners int
	if err := h.st.Pool().QueryRow(ctx, `SELECT count(*) FROM chat_members WHERE chat_id = $1 AND role = 'owner' AND left_at IS NULL`, chatID).Scan(&owners); err != nil || owners != 1 {
		t.Fatalf("owners = %d (%v), want 1", owners, err)
	}
}

func TestSyncMembersMakesTheAccountOwnerAMemberOfAChannelTheyOnlyFollow(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	owner := h.user("owner")
	chatID := h.group(owner)
	h.linkChat(owner, chatID, DirectionIn)
	sync := func(m ImportedMember) {
		if err := h.importInto(chatID, owner, func(it *ImportTx) error {
			_, err := it.SyncMembers(ctx, []ImportedMember{m}, false)
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	role := func() string {
		var r string
		if err := h.st.Pool().QueryRow(ctx, `SELECT role FROM chat_members WHERE chat_id = $1 AND user_id = $2 AND left_at IS NULL`, chatID, owner).Scan(&r); err != nil {
			return "none"
		}
		return r
	}
	sync(ImportedMember{UserID: owner, OwnerKnown: true})
	if role() != "member" {
		t.Fatalf("a follower of the channel = %s, want member", role())
	}
	sync(ImportedMember{UserID: owner, Admin: true, OwnerKnown: true})
	if role() != "admin" {
		t.Fatalf("made admin of the channel = %s", role())
	}
	sync(ImportedMember{UserID: owner, Admin: true, Owner: true, OwnerKnown: true})
	if role() != "owner" {
		t.Fatalf("the channel's creator = %s", role())
	}
}
