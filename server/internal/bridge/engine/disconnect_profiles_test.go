package engine_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/replyassist"
	"app.local/server/internal/replylock"
	"github.com/jackc/pgx/v5"
)

type silent struct{}

func (silent) AnnounceChatAnalysis(context.Context, int64, int64) error   { return nil }
func (silent) AnnounceContactProfile(context.Context, int64, int64) error { return nil }

// Removing an account with its chats erases its people, and the owner's
// contact profiles of them. It takes the owner's lock before any row: a
// result being stored is waited for without holding up anyone's row, and a
// profile saved meanwhile is not left behind for an erased person.
func TestDisconnectWaitsForTheOwnersReplyAssistant(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	pool := e.st.Pool()
	conv := e.group("g1")
	e.fake.AddHistory("g1", numbered(e, lan, 2)...)
	eng := e.start()
	chatID, err := eng.EnableChat(ctx, e.account, conv, 100)
	if err != nil {
		t.Fatal(err)
	}
	e.waitTexts(chatID, []string{"tin 1", "tin 2"})
	// Only Telegram and Zalo people have profiles.
	var person int64
	if _, err := pool.Exec(ctx, `UPDATE external_accounts SET source = 'telegram' WHERE id = $1`, e.account); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT min(user_id) FROM external_users WHERE account_id = $1`, e.account).Scan(&person); err != nil {
		t.Fatal(err)
	}
	replies, err := replyassist.New(pool, "primary", silent{}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	save := func() error {
		_, err := replies.UpsertContactProfile(ctx, e.owner, &appv1.UpsertContactProfileRequest{
			UserId: person, Role: appv1.ContactRole_CONTACT_ROLE_COLLEAGUE})
		return err
	}
	if err := save(); err != nil {
		t.Fatal(err)
	}
	waitBlocked := func(n int) {
		t.Helper()
		for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
			var got int
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
				WHERE a.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted`).Scan(&got); err != nil {
				t.Fatal(err)
			}
			if got == n {
				return
			}
		}
		t.Fatalf("not %d sessions waiting for the owner's lock", n)
	}

	storing, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = storing.Rollback(ctx) }()
	if err := replylock.Owner(ctx, storing, e.owner); err != nil {
		t.Fatal(err)
	}
	removed, saved := make(chan error, 1), make(chan error, 1)
	go func() { removed <- eng.Disconnect(ctx, e.owner, e.account, true) }()
	waitBlocked(1)
	go func() { saved <- save() }()
	waitBlocked(2)
	for _, sql := range []string{
		`SELECT 1 FROM users WHERE id = $1 FOR UPDATE NOWAIT`,
		`SELECT 1 FROM contact_profiles WHERE user_id = $1 FOR UPDATE NOWAIT`,
	} {
		if err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error { _, err := tx.Exec(ctx, sql, person); return err }); err != nil {
			t.Fatalf("a row is held while waiting: %v", err)
		}
	}
	if err := storing.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-removed; err != nil {
		t.Fatal(err)
	}
	if err := <-saved; !errors.Is(err, replyassist.ErrContactNotFound) {
		t.Fatalf("saving a profile of an erased person: %v", err)
	}
	var profiles int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM contact_profiles`).Scan(&profiles); err != nil || profiles != 0 {
		t.Fatalf("%d profiles left, %v", profiles, err)
	}
}

// lockedBuffer is a strings.Builder several goroutines may write to.
type lockedBuffer struct {
	mu sync.Mutex
	b  strings.Builder
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}
