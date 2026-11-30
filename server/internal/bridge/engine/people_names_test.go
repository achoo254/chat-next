package engine_test

import (
	"context"
	"slices"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/bridge"
	"app.local/server/internal/namemarks"
	"app.local/server/internal/peoplenames"
	"github.com/jackc/pgx/v5"
	"google.golang.org/protobuf/proto"
)

// told lists the people the owner's sessions were told of, oldest first.
func (e *env) told() []int64 {
	e.t.Helper()
	rows, err := e.st.Pool().Query(context.Background(), `SELECT "update" FROM user_updates WHERE user_id = $1 ORDER BY pts`, e.owner)
	if err != nil {
		e.t.Fatal(err)
	}
	list, err := pgx.CollectRows(rows, pgx.RowTo[[]byte])
	if err != nil {
		e.t.Fatal(err)
	}
	var out []int64
	for _, raw := range list {
		var u appv1.Update
		if err := proto.Unmarshal(raw, &u); err != nil {
			e.t.Fatal(err)
		}
		if p := u.GetContactProfile(); p != nil {
			out = append(out, p.GetUserId())
		}
	}
	return out
}

// waitTold waits for n notices and gives any other the time to come.
func (e *env) waitTold(n int) []int64 {
	e.t.Helper()
	for deadline := time.Now().Add(10 * time.Second); len(e.told()) < n && time.Now().Before(deadline); {
		time.Sleep(20 * time.Millisecond)
	}
	time.Sleep(1500 * time.Millisecond)
	got := e.told()
	if len(got) != n {
		e.t.Fatalf("told of %v, want %d notices", got, n)
	}
	return got
}

func (e *env) puppets() []int64 {
	e.t.Helper()
	rows, err := e.st.Pool().Query(context.Background(), `SELECT user_id FROM external_users WHERE account_id = $1 ORDER BY user_id`, e.account)
	if err != nil {
		e.t.Fatal(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		e.t.Fatal(err)
	}
	return ids
}

// The owner's open views hear of people renamed there, in one notice for
// many, and of people removed with their account; a profile is not needed.
func TestOwnerIsToldOfRenamedAndRemovedPeople(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	conv := e.group("g1")
	e.fake.AddHistory("g1", append(numbered(e, lan, 1), e.msg("2", minh, "tin 2", 1))...)
	eng := e.start()
	chatID, err := eng.EnableChat(ctx, e.account, conv, 100)
	if err != nil {
		t.Fatal(err)
	}
	e.waitTexts(chatID, []string{"tin 1", "tin 2"})
	if got := e.told(); len(got) != 0 {
		t.Fatalf("told of new people: %v", got)
	}
	people := e.puppets()
	for i, p := range []bridge.Participant{{ID: lan.ID, Name: "Lan mới"}, {ID: minh.ID, Name: "Minh mới"}} {
		m := e.msg([]string{"3", "4"}[i], p, []string{"tin 3", "tin 4"}[i], 2+i)
		e.fake.Push(bridge.Event{Message: &m})
	}
	e.waitTexts(chatID, []string{"tin 1", "tin 2", "tin 3", "tin 4"})
	if got := e.waitTold(1); !slices.Contains(people, got[0]) {
		t.Fatalf("told of %v, not one of %v", got, people)
	}
	if err := eng.Disconnect(ctx, e.owner, e.account, true); err != nil {
		t.Fatal(err)
	}
	if got := e.waitTold(2); !slices.Contains(people, got[1]) {
		t.Fatalf("told of %v, not one of %v", got, people)
	}
}

// A removed person is called so by what still marks them, also once nothing
// relates them to the owner; the people of another account keep their names,
// and stay unknown to anyone else.
func TestNamesAfterAnAccountIsRemoved(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	pool := e.st.Pool()
	conv := e.group("g1")
	e.fake.AddHistory("g1", numbered(e, lan, 1)...)
	eng := e.start()
	chatID, err := eng.EnableChat(ctx, e.account, conv, 100)
	if err != nil {
		t.Fatal(err)
	}
	e.waitTexts(chatID, []string{"tin 1"})
	removed := e.puppets()[0]
	// A second account of the owner, with a person of its own in no chat.
	var kept, stranger int64
	if err := pool.QueryRow(ctx, `
		WITH a AS (INSERT INTO external_accounts (owner_id, source, external_ref, secret, status) VALUES ($1, 'zalo', 'second', '\x00', 'stopped') RETURNING id),
			u AS (INSERT INTO users (id, tenant_id, username, name, external_source) VALUES (900001, 'primary', 'ext_900001', 'Người giữ', 'zalo') RETURNING id)
		INSERT INTO external_users (account_id, external_user_id, user_id) SELECT a.id, 'k', u.id FROM a, u RETURNING user_id`, e.owner).Scan(&kept); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `INSERT INTO users (id, tenant_id, idp_sub, username, name) VALUES (900002, 'primary', 'acc_la', 'nguoi_la', 'Người lạ') RETURNING id`).Scan(&stranger); err != nil {
		t.Fatal(err)
	}
	names := func(owner int64) peoplenames.Names {
		t.Helper()
		n, err := peoplenames.Load(ctx, pool, "primary", owner, []int64{removed, kept, stranger})
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	if n := names(e.owner); n.Of(removed) != lan.Name || n.Of(kept) != "Người giữ" || n.Of(stranger) != namemarks.Unknown {
		t.Fatalf("before: %v", n)
	}
	if n := names(stranger); n.Of(removed) != namemarks.Unknown || n.Of(kept) != namemarks.Unknown {
		t.Fatalf("someone else reads %v", n)
	}
	if err := eng.Disconnect(ctx, e.owner, e.account, true); err != nil {
		t.Fatal(err)
	}
	if n := names(e.owner); n.Of(removed) != namemarks.Deleted || n.Of(kept) != "Người giữ" || n.Of(stranger) != namemarks.Unknown {
		t.Fatalf("after: %v", n)
	}
}

// Deleting a private chat the owner showed AI forgets the pair; deleting a
// hidden one keeps it, which goes on hiding the person.
func TestDeletedPrivateChatHidesItsPersonOnlyWhenItWasHidden(t *testing.T) {
	for _, hidden := range []bool{false, true} {
		e := newEnv(t)
		ctx := context.Background()
		conv := bridge.Conversation{ID: "dm1", Kind: bridge.ConvPrivate, Peer: &lan}
		e.fake.AddConversation(conv)
		e.fake.AddHistory("dm1", numbered(e, lan, 1)...)
		eng := e.start()
		chatID, err := eng.EnableChat(ctx, e.account, conv, 100)
		if err != nil {
			t.Fatal(err)
		}
		e.waitTexts(chatID, []string{"tin 1"})
		if _, err := e.st.Pool().Exec(ctx, `UPDATE chat_members SET hidden_from_ai = $3 WHERE chat_id = $1 AND user_id = $2`, chatID, e.owner, hidden); err != nil {
			t.Fatal(err)
		}
		if err := e.chat.DeleteImportedChat(ctx, e.owner, chatID); err != nil {
			t.Fatal(err)
		}
		var pairs, live int
		if err := e.st.Pool().QueryRow(ctx, `SELECT (SELECT count(*) FROM private_chats WHERE chat_id = $1),
			(SELECT count(*) FROM chats WHERE id = $1 AND deleted_at IS NULL)`, chatID).Scan(&pairs, &live); err != nil {
			t.Fatal(err)
		}
		if live != 0 || (pairs == 1) != hidden {
			t.Fatalf("hidden %v: %d pairs, %d chats left", hidden, pairs, live)
		}
	}
}
