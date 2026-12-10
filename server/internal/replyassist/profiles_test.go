package replyassist

import (
	"context"
	"errors"
	"testing"

	appv1 "app.local/server/gen/app/v1"
)

// Profiles are kept for people of the owner's own bridge accounts; the AI
// fields only for Telegram people.
func TestContactProfiles(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	upsert := func(m *appv1.UpsertContactProfileRequest) (*appv1.ContactProfile, error) {
		return f.svc.UpsertContactProfile(ctx, f.owner, m)
	}
	p, err := upsert(&appv1.UpsertContactProfileRequest{UserId: f.peer, DisplayName: " Anh Hùng ", AddressForm: "anh",
		Role: appv1.ContactRole_CONTACT_ROLE_COLLEAGUE, Projects: []string{"OneDash", " "}, AiSummary: new("Làm cùng dự án")})
	if err != nil || p.GetApp() != appv1.ContactApp_CONTACT_APP_TELEGRAM || p.GetDisplayName() != "Anh Hùng" ||
		len(p.GetProjects()) != 1 || p.GetAiSummary() != "Làm cùng dự án" {
		t.Fatalf("telegram profile: %v, %v", p, err)
	}
	// Unset AI fields keep what is stored.
	if p, err = upsert(&appv1.UpsertContactProfileRequest{UserId: f.peer, Role: appv1.ContactRole_CONTACT_ROLE_BOSS}); err != nil ||
		p.GetAiSummary() != "Làm cùng dự án" || p.GetRole() != appv1.ContactRole_CONTACT_ROLE_BOSS {
		t.Fatalf("update: %v, %v", p, err)
	}
	if _, err := upsert(&appv1.UpsertContactProfileRequest{UserId: f.zalo, Role: appv1.ContactRole_CONTACT_ROLE_FAMILY,
		AiSummary: new("đoán")}); err == nil {
		t.Fatal("AI fields kept on a Zalo profile")
	}
	if p, err := upsert(&appv1.UpsertContactProfileRequest{UserId: f.zalo, Role: appv1.ContactRole_CONTACT_ROLE_FAMILY}); err != nil ||
		p.GetApp() != appv1.ContactApp_CONTACT_APP_ZALO {
		t.Fatalf("zalo profile: %v, %v", p, err)
	}
	for _, id := range []int64{f.stranger, f.owner} {
		if _, err := upsert(&appv1.UpsertContactProfileRequest{UserId: id, Role: appv1.ContactRole_CONTACT_ROLE_OTHER_DEPT}); !errors.Is(err, ErrContactNotFound) {
			t.Fatalf("user %d of no bridge account of the owner: %v", id, err)
		}
	}
	if _, err := upsert(&appv1.UpsertContactProfileRequest{UserId: f.mate}); err == nil {
		t.Fatal("a profile without a role was kept")
	}
	list, err := f.svc.ListContactProfiles(ctx, f.owner, appv1.ContactApp_CONTACT_APP_ZALO)
	if err != nil || len(list) != 1 || list[0].GetUserId() != f.zalo {
		t.Fatalf("zalo list: %v, %v", list, err)
	}
	if err := f.svc.DeleteContactProfile(ctx, f.owner, f.zalo); err != nil {
		t.Fatal(err)
	}
	if list, _ := f.svc.ListContactProfiles(ctx, f.owner, appv1.ContactApp_CONTACT_APP_UNSPECIFIED); len(list) != 1 {
		t.Fatalf("after delete: %v", list)
	}
}

// Erasing the account forgets the owner's profiles.
func TestDataLifecycle(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	if _, err := f.svc.UpsertContactProfile(ctx, f.owner, &appv1.UpsertContactProfileRequest{
		UserId: f.peer, Role: appv1.ContactRole_CONTACT_ROLE_COLLEAGUE}); err != nil {
		t.Fatal(err)
	}
	f.exec(`UPDATE users SET deleted_at = now() WHERE id = $1`, f.owner)
	if n := f.count(`SELECT count(*) FROM contact_profiles WHERE owner_id = $1`, f.owner); n != 0 {
		t.Fatalf("%d profiles kept after erasing the account", n)
	}
}

// A Telegram profile whose name is not the person's name yet queues that name for the
// owner's Telegram contact list, once per change; a Zalo profile, or a name that is the
// person's already, queues nothing, and deleting the profile takes nothing back.
func TestAProfileNameGoesToTheOwnersTelegramContacts(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	renames := func() int {
		return f.count(`SELECT count(*) FROM external_outbox WHERE op = 'contact_rename' AND status = 'pending'`)
	}
	save := func(user int64, name string) {
		t.Helper()
		if _, err := f.svc.UpsertContactProfile(ctx, f.owner, &appv1.UpsertContactProfileRequest{UserId: user, DisplayName: name,
			Role: appv1.ContactRole_CONTACT_ROLE_COLLEAGUE}); err != nil {
			t.Fatal(err)
		}
	}
	save(f.zalo, "Em Zalo")
	save(f.mate, "mate") // the name the person has already
	if n := renames(); n != 0 {
		t.Fatalf("%d renames queued for a Zalo person and an unchanged name", n)
	}
	save(f.peer, " Anh Trưởng nhóm ")
	if n := renames(); n != 1 {
		t.Fatalf("%d renames queued, want 1", n)
	}
	var account, chatID, seq int64
	var feat, payload string
	if err := f.st.Pool().QueryRow(ctx, `SELECT account_id, chat_id, seq, feature, payload::text FROM external_outbox WHERE op = 'contact_rename'`).
		Scan(&account, &chatID, &seq, &feat, &payload); err != nil {
		t.Fatal(err)
	}
	if chatID != dmChat || seq != f.peer || feat != "members" || payload != `{"name": "Anh Trưởng nhóm", "user": "p"}` {
		t.Fatalf("row: chat %d seq %d feature %s payload %s; want the private chat, the person and the trimmed name", chatID, seq, feat, payload)
	}
	// A second name before the first went out replaces it.
	save(f.peer, "Anh Nhóm trưởng")
	if n := f.count(`SELECT count(*) FROM external_outbox WHERE op = 'contact_rename'`); n != 1 {
		t.Fatalf("%d rows after a second name, want the one replaced", n)
	}
	if n := f.count(`SELECT count(*) FROM external_outbox WHERE op = 'contact_rename' AND payload->>'name' = 'Anh Nhóm trưởng'`); n != 1 {
		t.Fatal("the newer name did not replace the one waiting")
	}
	if err := f.svc.DeleteContactProfile(ctx, f.owner, f.peer); err != nil {
		t.Fatal(err)
	}
	if n := renames(); n != 1 {
		t.Fatalf("deleting the profile changed the queued name: %d pending", n)
	}
}

// A Telegram account with no synced chat left cannot carry the name to the owner's
// contacts: the profile is saved anyway.
func TestAProfileIsSavedWhenNoChatCanCarryItsNameToTelegram(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	if _, err := f.st.Pool().Exec(ctx, `DELETE FROM external_chats`); err != nil {
		t.Fatal(err)
	}
	p, err := f.svc.UpsertContactProfile(ctx, f.owner, &appv1.UpsertContactProfileRequest{UserId: f.peer, DisplayName: "Anh Trưởng nhóm",
		Role: appv1.ContactRole_CONTACT_ROLE_COLLEAGUE})
	if err != nil {
		t.Fatal(err)
	}
	if p.GetDisplayName() != "Anh Trưởng nhóm" {
		t.Fatalf("saved %q", p.GetDisplayName())
	}
	if n := f.count(`SELECT count(*) FROM external_outbox WHERE op = 'contact_rename'`); n != 0 {
		t.Fatalf("%d names queued with no chat to carry them", n)
	}
}
