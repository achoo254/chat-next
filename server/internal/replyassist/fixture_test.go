package replyassist

import (
	"context"
	"io"
	"log/slog"
	"os"
	"strconv"
	"sync"
	"testing"
	"time"

	"app.local/server/internal/store"
	"app.local/server/internal/store/testdb"
)

const tenant = "primary"

func TestMain(m *testing.M) {
	os.Exit(testdb.Main(m))
}

// announcer records the announcements.
type announcer struct {
	mu       sync.Mutex
	analyses []int64
	profiles []int64
}

func (a *announcer) AnnounceChatAnalysis(_ context.Context, _, chatID int64) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.analyses = append(a.analyses, chatID)
	return nil
}

func (a *announcer) AnnounceContactProfile(_ context.Context, _, userID int64) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.profiles = append(a.profiles, userID)
	return nil
}

// Chats of the fixture.
const (
	// dmChat: the owner and peer, synced with Telegram by the owner.
	dmChat int64 = 1001
	// groupChat: the owner, peer and colleague, synced with Telegram.
	groupChat int64 = 1002
	// zaloChat: the owner and zaloPerson, synced with Zalo.
	zaloChat int64 = 1003
	// foreignChat: the owner and stranger, synced with Telegram by the
	// stranger's own account.
	foreignChat int64 = 1004
	// plainChat: synced with Telegram by the owner, without the owner.
	plainChat int64 = 1005
)

// fixture is a database with an owner, their bridge accounts and chats.
type fixture struct {
	t        *testing.T
	st       *store.Store
	svc      *Service
	ann      *announcer
	clock    time.Time
	owner    int64
	peer     int64
	mate     int64
	zalo     int64
	stranger int64
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	ctx := context.Background()
	st := testdb.Open(t)
	if err := st.EnsureTenant(ctx, tenant, "hoandat.com", "hoandat.com"); err != nil {
		t.Fatal(err)
	}
	f := &fixture{t: t, st: st, ann: &announcer{}, clock: time.Date(2026, 11, 29, 3, 0, 0, 0, time.UTC)}
	user := func(sub, name string) int64 {
		u, err := st.UpsertIdPUser(ctx, tenant, store.IdPProfile{Sub: sub, PreferredUsername: name, Name: name})
		if err != nil {
			t.Fatal(err)
		}
		return u.ID
	}
	f.owner, f.peer, f.mate = user("acc_owner", "owner"), user("acc_peer", "peer"), user("acc_mate", "mate")
	f.zalo, f.stranger = user("acc_zalo", "zalo_person"), user("acc_stranger", "stranger")
	svc, err := New(st.Pool(), tenant, f.ann, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	svc.now = func() time.Time { return f.clock }
	f.svc = svc

	tg := f.account(f.owner, "telegram", "tg-owner")
	za := f.account(f.owner, "zalo", "za-owner")
	other := f.account(f.stranger, "telegram", "tg-stranger")
	f.exec(`INSERT INTO external_users (account_id, external_user_id, user_id) VALUES ($1, 'p', $2), ($1, 'm', $3), ($4, 'z', $5)`,
		tg, f.peer, f.mate, za, f.zalo)
	f.chat(dmChat, "private", tg, f.owner, f.peer)
	f.exec(`INSERT INTO private_chats (tenant_id, user_low, user_high, chat_id) VALUES ($1, least($2::bigint, $3::bigint), greatest($2::bigint, $3::bigint), $4)`,
		tenant, f.owner, f.peer, dmChat)
	f.chat(groupChat, "group", tg, f.owner, f.peer, f.mate)
	f.chat(zaloChat, "group", za, f.owner, f.zalo)
	f.chat(foreignChat, "group", other, f.owner, f.stranger)
	f.chat(plainChat, "group", tg, f.peer)
	return f
}

func (f *fixture) exec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.st.Pool().Exec(context.Background(), sql, args...); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) account(owner int64, source, ref string) int64 {
	f.t.Helper()
	var id int64
	if err := f.st.Pool().QueryRow(context.Background(), `
		INSERT INTO external_accounts (owner_id, source, external_ref, secret) VALUES ($1, $2, $3, '\x00') RETURNING id`,
		owner, source, ref).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

// chat makes a chat linked to account with members.
func (f *fixture) chat(id int64, typ string, account int64, members ...int64) {
	f.t.Helper()
	f.exec(`INSERT INTO chats (id, tenant_id, type, creator_id) VALUES ($1, $2, $3, $4)`, id, tenant, typ, members[0])
	f.exec(`INSERT INTO external_chats (account_id, external_chat_id, chat_id) VALUES ($1, $2, $3)`, account, strconv.FormatInt(id, 10), id)
	for _, m := range members {
		f.exec(`INSERT INTO chat_members (chat_id, user_id) VALUES ($1, $2)`, id, m)
	}
}

// post adds a message of from to chat and returns its seq.
func (f *fixture) post(chatID, from int64, text string, replyTo int64) int64 {
	f.t.Helper()
	var seq int64
	if err := f.st.Pool().QueryRow(context.Background(), `UPDATE chats SET last_seq = last_seq + 1 WHERE id = $1 RETURNING last_seq`,
		chatID).Scan(&seq); err != nil {
		f.t.Fatal(err)
	}
	f.exec(`INSERT INTO messages (chat_id, seq, id, from_id, text, reply_to_seq) VALUES ($1, $2, $3, $4, $5, $6)`,
		chatID, seq, chatID*10000+seq, from, text, replyTo)
	return seq
}

func (f *fixture) count(sql string, args ...any) int {
	f.t.Helper()
	var n int
	if err := f.st.Pool().QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		f.t.Fatal(err)
	}
	return n
}
