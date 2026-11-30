package replyassist

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/replylock"
	"github.com/jackc/pgx/v5"
)

// people gives the owner profiles of the peer and the mate with n overdue
// items each, and puts the rows with the lowest keys last on disk, where a
// scan that keeps no order finds them last.
func (f *fixture) people(n int) {
	f.t.Helper()
	for _, id := range []int64{f.peer, f.mate} {
		f.profile(id)
		f.exec(`INSERT INTO contact_open_items (owner_id, profile_user_id, chat_id, text, direction, due_at)
			SELECT $1, $2, $3, 'việc ' || $2::bigint || ' ' || g, 'owner_owes', $4 FROM generate_series(1, $5::int) g`,
			f.owner, id, groupChat, f.clock.Add(-time.Hour), n)
	}
	f.exec(`UPDATE contact_profiles SET notes = 'x' WHERE user_id = (SELECT min(user_id) FROM contact_profiles)`)
	f.exec(`UPDATE contact_open_items SET text = text || '!' WHERE id = ANY (
		SELECT min(id) FROM contact_open_items GROUP BY profile_user_id)`)
	f.exec(`ANALYZE contact_profiles`)
	f.exec(`ANALYZE contact_open_items`)
}

// Everything that locks several profiles or items takes them by person and
// by id: while it waits for the lowest, it holds none above.
func TestRemovalsLockInOrder(t *testing.T) {
	ctx := context.Background()
	erasing := func(f *fixture) error {
		return pgx.BeginFunc(ctx, f.st.Pool(), func(tx pgx.Tx) error { return replylock.Erasing(ctx, tx, f.owner) })
	}
	for name, c := range map[string]struct {
		run       func(f *fixture) error
		pin, free string
	}{
		"erasing: profiles": {erasing,
			`SELECT 1 FROM contact_profiles WHERE user_id = (SELECT min(user_id) FROM contact_profiles) FOR UPDATE`,
			`SELECT 1 FROM contact_profiles WHERE user_id > (SELECT min(user_id) FROM contact_profiles) FOR UPDATE NOWAIT`},
		"erasing: items": {erasing,
			`SELECT 1 FROM contact_open_items WHERE id = (SELECT min(id) FROM contact_open_items) FOR UPDATE`,
			`SELECT 1 FROM contact_open_items WHERE id > (SELECT min(id) FROM contact_open_items) FOR UPDATE NOWAIT`},
		"deleting a profile: its items": {
			func(f *fixture) error { return f.svc.DeleteContactProfile(ctx, f.owner, f.peer) },
			`SELECT 1 FROM contact_open_items WHERE id = (SELECT min(id) FROM contact_open_items) FOR UPDATE`,
			`SELECT 1 FROM contact_open_items WHERE id > (SELECT min(id) FROM contact_open_items) FOR UPDATE NOWAIT`},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.people(5)
			pin := f.tx()
			f.in(pin, c.pin)
			done := async(func() error { return c.run(f) })
			f.waitBlocked(1)
			probe := f.tx()
			f.in(probe, c.free)
			if err := errors.Join(probe.Rollback(ctx), pin.Rollback(ctx)); err != nil {
				t.Fatal(err)
			}
			finished(t, name, done)
		})
	}
}

// The real calls at once, round after round: nothing fails, and the lock
// order leaves no deadlock for the retry to hide.
func TestReplyAssistantCallsAtOnce(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	var mu sync.Mutex
	var log bytes.Buffer
	f.svc.logger = slog.New(slog.NewTextHandler(writerFunc(func(p []byte) (int, error) {
		mu.Lock()
		defer mu.Unlock()
		return log.Write(p)
	}), nil))
	f.exec(`INSERT INTO advisor_profiles (user_id, reply_daily_cap) VALUES ($1, 500) ON CONFLICT (user_id) DO UPDATE SET reply_daily_cap = 500`, f.owner)
	f.post(groupChat, f.peer, "chung", 0)
	f.post(dmChat, f.peer, "riêng", 0)
	out := &notices{bot: 1}
	reminders, err := NewReminders(f.svc, ReminderDeps{Chats: out, Bot: out, Push: out, Origin: "https://chat.example/"})
	if err != nil {
		t.Fatal(err)
	}
	for round := range 25 {
		f.exec(`DELETE FROM contact_profiles`)
		f.people(6)
		var items []overdueItem
		rows, err := f.st.Pool().Query(ctx, `SELECT id, owner_id, chat_id FROM contact_open_items ORDER BY id DESC`)
		if err != nil {
			t.Fatal(err)
		}
		items, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (overdueItem, error) {
			var it overdueItem
			err := row.Scan(&it.ID, &it.Owner, &it.ChatID)
			return it, err
		})
		if err != nil {
			t.Fatal(err)
		}
		group, dm := f.begin(groupChat, false), f.begin(dmChat, false)
		result := func(chatID int64, b *appv1.BeginChatAnalysisResponse) func() error {
			return func() error {
				_, err := f.put(chatID, b, func(m *appv1.PutChatAnalysisRequest) {
					for _, id := range []int64{f.mate, f.peer} {
						m.ProfileUpdates = append(m.ProfileUpdates, &appv1.ContactAIUpdate{UserId: id, AiSummary: "AI"})
						m.OpenItems = append(m.OpenItems, &appv1.FoundOpenItem{UserId: id, Text: "mới",
							Direction: appv1.OpenItemDirection_OPEN_ITEM_DIRECTION_THEY_OWE})
					}
				})
				return err
			}
		}
		calls := []func() error{
			result(groupChat, group),
			result(dmChat, dm),
			func() error { return f.svc.DeleteContactProfile(ctx, f.owner, f.peer) },
			func() error {
				return pgx.BeginFunc(ctx, f.st.Pool(), func(tx pgx.Tx) error {
					if err := replylock.Erasing(ctx, tx, f.owner); err != nil {
						return err
					}
					_, err := tx.Exec(ctx, `DELETE FROM contact_profiles WHERE user_id = $1`, f.mate)
					return err
				})
			},
			func() error { return reminders.remindOwner(ctx, f.owner, items) },
			func() error {
				_, err := f.svc.BeginChatAnalysis(ctx, f.owner, Begin{MachineID: 1, ChatID: dmChat})
				return err
			},
			func() error { return f.svc.cleanContexts(ctx) },
		}
		var wg sync.WaitGroup
		start := make(chan struct{})
		results := make([]error, len(calls))
		for i, call := range calls {
			wg.Go(func() { <-start; results[i] = call() })
		}
		close(start)
		wg.Wait()
		for i, err := range results {
			if err != nil {
				t.Fatalf("round %d, call %d: %v", round, i, err)
			}
		}
	}
	if strings.Contains(log.String(), "deadlock") {
		t.Fatalf("a deadlock was retried: %s", log.String())
	}
}

type writerFunc func([]byte) (int, error)

func (w writerFunc) Write(p []byte) (int, error) { return w(p) }

// A chat hidden while a run begins leaves nothing the run was handed.
func TestHidingWhileARunBegins(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.profile(f.peer)
	f.post(dmChat, f.peer, "hỏi", 0)
	hiding := f.tx()
	f.in(hiding, `SELECT 1 FROM chats WHERE id = $1 FOR UPDATE`, dmChat)
	begun := async(func() error {
		_, err := f.svc.BeginChatAnalysis(ctx, f.owner, Begin{MachineID: 1, ChatID: dmChat})
		return err
	})
	f.waitBlocked(1)
	f.in(hiding, `UPDATE chat_members SET hidden_from_ai = true WHERE chat_id = $1 AND user_id = $2`, dmChat, f.owner)
	if err := hiding.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-begun; !errors.Is(err, ErrHidden) || f.contexts() != 0 || f.openRuns() != 0 {
		t.Fatalf("%v, %d contexts, %d runs", err, f.contexts(), f.openRuns())
	}
}

// The last run of the day is given once, however many ask at the same time.
func TestLastRunOfTheDayIsGivenOnce(t *testing.T) {
	f := newFixture(t)
	f.post(dmChat, f.peer, "hỏi", 0)
	for range DefaultDailyCap - 1 {
		f.begin(dmChat, false)
	}
	var wg sync.WaitGroup
	results := make(chan error, 6)
	for i := range cap(results) {
		wg.Go(func() {
			_, err := f.svc.BeginChatAnalysis(context.Background(), f.owner, Begin{MachineID: 1, ChatID: []int64{dmChat, groupChat}[i%2]})
			results <- err
		})
	}
	wg.Wait()
	close(results)
	given := 0
	for err := range results {
		if err == nil {
			given++
		} else if !errors.Is(err, ErrCapReached) {
			t.Fatal(err)
		}
	}
	if given != 1 || f.contexts() != DefaultDailyCap {
		t.Fatalf("%d runs given, %d contexts", given, f.contexts())
	}
}

// A beginning ended by a deadlock is done again and counts as one run; the
// answer is the one that was kept.
func TestBegunRunIsCountedOnceAfterADeadlock(t *testing.T) {
	f := newFixture(t)
	f.profile(f.peer)
	f.post(dmChat, f.peer, "hỏi", 0)
	f.exec(`CREATE SEQUENCE test_tries`)
	f.exec(`CREATE FUNCTION test_deadlock_once() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			IF nextval('test_tries') = 1 THEN RAISE EXCEPTION 'deadlock' USING ERRCODE = '40P01'; END IF;
			RETURN NEW;
		END $$`)
	f.exec(`CREATE TRIGGER test_deadlock BEFORE INSERT ON reply_run_contexts FOR EACH ROW EXECUTE FUNCTION test_deadlock_once()`)
	b := f.begin(dmChat, false)
	if f.openRuns() != 1 || f.contexts() != 1 || b.GetRunsLeft() != DefaultDailyCap-1 || len(b.GetProfiles()) != 1 ||
		f.count(`SELECT count(*) FROM reply_run_contexts WHERE run_id = $1`, b.GetRunId()) != 1 || f.count(`SELECT last_value FROM test_tries`) != 2 {
		t.Fatalf("%d runs, %d contexts, %v", f.openRuns(), f.contexts(), b)
	}
}

// A profile from before the versions, still at 1, is kept apart from an
// edit made during a run like any other.
func TestProfileFromBeforeTheVersions(t *testing.T) {
	for _, edited := range []bool{false, true} {
		f := newFixture(t)
		f.profile(f.peer)
		f.exec(`ALTER TABLE contact_profiles DISABLE TRIGGER contact_profiles_version`)
		f.exec(`UPDATE contact_profiles SET revision = 1, incarnation = 1`)
		f.exec(`ALTER TABLE contact_profiles ENABLE TRIGGER contact_profiles_version`)
		f.post(dmChat, f.peer, "hỏi", 0)
		b := f.begin(dmChat, false)
		want := "AI viết"
		if edited {
			want = "chủ viết"
			f.exec(`UPDATE contact_profiles SET ai_summary = 'chủ viết'`)
		}
		if _, err := f.put(dmChat, b, learnt(f, "AI viết", "việc")); err != nil {
			t.Fatal(err)
		}
		if got := f.peerProfile(); got.GetAiSummary() != want || got.GetOpenItemCount() != 1 {
			t.Fatalf("edited %v: %v", edited, got)
		}
	}
}
