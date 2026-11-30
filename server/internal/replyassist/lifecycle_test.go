package replyassist

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

func (f *fixture) contexts() int {
	f.t.Helper()
	return f.count(`SELECT count(*) FROM reply_run_contexts`)
}

func (f *fixture) openRuns() int {
	f.t.Helper()
	return f.count(`SELECT count(*) FROM reply_analysis_runs WHERE finished_at IS NULL`)
}

// tx starts a transaction of the test that is rolled back at its end
// unless it was committed.
func (f *fixture) tx() pgx.Tx {
	f.t.Helper()
	tx, err := f.st.Pool().Begin(context.Background())
	if err != nil {
		f.t.Fatal(err)
	}
	f.t.Cleanup(func() { _ = tx.Rollback(context.Background()) })
	return tx
}

func (f *fixture) in(tx pgx.Tx, sql string, args ...any) {
	f.t.Helper()
	if _, err := tx.Exec(context.Background(), sql, args...); err != nil {
		f.t.Fatalf("%s: %v", sql, err)
	}
}

// waitBlocked waits until n sessions of the test's database wait for a lock.
func (f *fixture) waitBlocked(n int) {
	f.t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		if f.count(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`) == n {
			return
		}
	}
	f.t.Fatalf("not %d sessions waiting for a lock", n)
}

func async(fn func() error) <-chan error {
	done := make(chan error, 1)
	go func() { done <- fn() }()
	return done
}

func finished(t *testing.T, what string, done <-chan error) {
	t.Helper()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("%s: %v", what, err)
		}
	case <-time.After(10 * time.Second):
		t.Fatalf("%s did not finish", what)
	}
}

// Whatever ends a run, or takes its chat away from AI, removes what it was
// handed.
func TestRunContextIsRemoved(t *testing.T) {
	ctx := context.Background()
	invalidJSON := func(m *appv1.PutChatAnalysisRequest) { m.ResultJson = `{"a":"\u0000"}` }
	for name, c := range map[string]struct {
		do func(*testing.T, *fixture, *appv1.BeginChatAnalysisResponse)
		// open: the run is not finished (nothing came for it).
		open bool
	}{
		"stored": {do: func(t *testing.T, f *fixture, b *appv1.BeginChatAnalysisResponse) {
			if out, err := f.put(dmChat, b, nil); err != nil || !out.GetStored() {
				t.Fatal(out, err)
			}
		}},
		"superseded": {do: func(t *testing.T, f *fixture, b *appv1.BeginChatAnalysisResponse) {
			if out, err := f.put(dmChat, f.begin(dmChat, true), nil); err != nil || !out.GetStored() {
				t.Fatal(out, err)
			}
			if out, err := f.put(dmChat, b, nil); err != nil || out.GetStored() {
				t.Fatal(out, err)
			}
		}},
		"refused by its bounds": {do: func(t *testing.T, f *fixture, b *appv1.BeginChatAnalysisResponse) {
			if _, err := f.put(dmChat, b, func(m *appv1.PutChatAnalysisRequest) { m.ResultJson = "[]" }); err == nil {
				t.Fatal("stored")
			}
		}},
		"refused by the database": {do: func(t *testing.T, f *fixture, b *appv1.BeginChatAnalysisResponse) {
			if _, err := f.put(dmChat, b, invalidJSON); err == nil {
				t.Fatal("stored")
			}
		}},
		"hidden, then refused": {do: func(t *testing.T, f *fixture, b *appv1.BeginChatAnalysisResponse) {
			f.hide(dmChat, true)
			if n := f.contexts(); n != 0 {
				t.Fatalf("%d contexts once hidden", n)
			}
			if _, err := f.put(dmChat, b, nil); !errors.Is(err, ErrHidden) {
				t.Fatal(err)
			}
		}},
		"hidden and shown again": {open: true, do: func(t *testing.T, f *fixture, b *appv1.BeginChatAnalysisResponse) {
			f.hide(dmChat, true)
			f.hide(dmChat, false)
			if _, err := f.put(dmChat, b, nil); !errors.Is(err, ErrRunNotFound) {
				t.Fatal(err)
			}
		}},
		"left": {open: true, do: func(_ *testing.T, f *fixture, _ *appv1.BeginChatAnalysisResponse) {
			f.exec(`UPDATE chat_members SET left_at = now() WHERE chat_id = $1 AND user_id = $2`, dmChat, f.owner)
		}},
		"cleared": {do: func(t *testing.T, f *fixture, b *appv1.BeginChatAnalysisResponse) {
			f.exec(`UPDATE chat_members SET visible_from_seq = 2 WHERE chat_id = $1 AND user_id = $2`, dmChat, f.owner)
			if out, err := f.put(dmChat, b, nil); err != nil || out.GetStored() {
				t.Fatal(out, err)
			}
		}},
		"chat deleted": {open: true, do: func(_ *testing.T, f *fixture, _ *appv1.BeginChatAnalysisResponse) {
			f.exec(`DELETE FROM chat_members WHERE chat_id = $1`, dmChat)
		}},
		"past its time, cleaned": {open: true, do: func(t *testing.T, f *fixture, b *appv1.BeginChatAnalysisResponse) {
			f.exec(`UPDATE reply_run_contexts SET expires_at = now() - interval '1 second'`)
			if _, err := f.put(dmChat, b, nil); !errors.Is(err, ErrRunNotFound) {
				t.Fatal(err)
			}
			if err := f.svc.cleanContexts(ctx); err != nil {
				t.Fatal(err)
			}
		}},
		"finished by the previous binary": {do: func(_ *testing.T, f *fixture, b *appv1.BeginChatAnalysisResponse) {
			f.exec(`UPDATE reply_analysis_runs SET finished_at = now() WHERE id = $1`, b.GetRunId())
		}},
		"abandoned, then a run of the previous binary": {open: true, do: func(_ *testing.T, f *fixture, _ *appv1.BeginChatAnalysisResponse) {
			f.exec(`UPDATE reply_run_contexts SET expires_at = now() - interval '1 second'`)
			f.exec(`INSERT INTO reply_analysis_runs (owner_id, chat_id, machine_id, day, visible_from_seq, opus, deep, finished_at)
				VALUES ($1, 1, 1, now(), 0, false, false, now())`, f.mate)
		}},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.post(dmChat, f.peer, "hỏi", 0)
			b := f.begin(dmChat, false)
			if n := f.contexts(); n != 1 {
				t.Fatalf("%d contexts of a new run", n)
			}
			c.do(t, f, b)
			if n := f.contexts(); n != 0 {
				t.Fatalf("%d contexts left", n)
			}
			if n := f.openRuns(); (n > 0) != c.open {
				t.Fatalf("%d runs not finished", n)
			}
			if f.count(`SELECT count(*) FROM reply_analysis_runs WHERE owner_id = $1`, f.owner) == 0 {
				t.Fatal("the run is not counted any more")
			}
		})
	}
}

// A failure that may pass leaves the run open, so the same result can come
// again.
func TestPassingFailureLeavesTheRunOpen(t *testing.T) {
	f := newFixture(t)
	f.post(dmChat, f.peer, "hỏi", 0)
	b := f.begin(dmChat, false)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	m := &appv1.PutChatAnalysisRequest{RunId: b.GetRunId(), ChatId: dmChat, ThroughSeq: b.GetThroughSeq(), Model: "sonnet", ResultJson: `{}`}
	if _, err := f.svc.PutChatAnalysis(ctx, f.owner, PutResult{MachineID: 1, Request: m}); err == nil {
		t.Fatal("stored with a cancelled context")
	}
	if f.openRuns() != 1 || f.contexts() != 1 {
		t.Fatal("the run ended")
	}
	if out, err := f.put(dmChat, b, nil); err != nil || !out.GetStored() {
		t.Fatalf("again: %v, %v", out, err)
	}
}

// Another machine or chat cannot end a run with a bad result.
func TestRefusedResultEndsOnlyItsOwnRun(t *testing.T) {
	f := newFixture(t)
	f.post(dmChat, f.peer, "hỏi", 0)
	b := f.begin(dmChat, false)
	for _, r := range []PutResult{
		{MachineID: 2, Request: &appv1.PutChatAnalysisRequest{RunId: b.GetRunId(), ChatId: dmChat}},
		{MachineID: 1, Request: &appv1.PutChatAnalysisRequest{RunId: b.GetRunId(), ChatId: groupChat}},
	} {
		if _, err := f.svc.PutChatAnalysis(context.Background(), f.owner, r); err == nil {
			t.Fatal("stored")
		}
	}
	if f.openRuns() != 1 || f.contexts() != 1 {
		t.Fatal("the run ended")
	}
}

// A run the previous binary began has no context: its analysis is stored,
// what it says of people is not.
func TestRunOfThePreviousBinary(t *testing.T) {
	f := newFixture(t)
	f.profile(f.peer)
	f.post(dmChat, f.peer, "hỏi", 0)
	b := f.begin(dmChat, false)
	f.exec(`DELETE FROM reply_run_contexts`)
	f.exec(`UPDATE reply_analysis_runs SET has_context = false`)
	if out, err := f.put(dmChat, b, learnt(f, "AI viết", "việc")); err != nil || !out.GetStored() {
		t.Fatalf("result: %v, %v", out, err)
	}
	if got := f.peerProfile(); got.GetAiSummary() != "" || got.GetOpenItemCount() != 0 {
		t.Fatalf("findings written: %v", got)
	}
}

// The AI fields a run could not read are not replaced by what it wrote
// without them, also when their source is shown again meanwhile.
func TestRunDoesNotReplaceWhatItCouldNotRead(t *testing.T) {
	f := newFixture(t)
	f.profile(f.peer)
	f.post(dmChat, f.peer, "riêng", 0)
	if _, err := f.put(dmChat, f.begin(dmChat, false), learnt(f, "từ chat riêng", "việc riêng")); err != nil {
		t.Fatal(err)
	}
	f.post(groupChat, f.peer, "chung", 0)
	f.hide(dmChat, true)
	b := f.begin(groupChat, false)
	f.hide(dmChat, false)
	if _, err := f.put(groupChat, b, learnt(f, "chỉ nhóm", "việc nhóm")); err != nil {
		t.Fatal(err)
	}
	if got := f.peerProfile().GetAiSummary(); got != "từ chat riêng" {
		t.Fatalf("summary = %q", got)
	}
}

// The cleanup takes every row past its time but those someone else holds.
func TestCleanContextsSkipsLockedRows(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.exec(`INSERT INTO reply_analysis_runs (id, owner_id, chat_id, machine_id, day, visible_from_seq, opus, deep)
		SELECT 10000 + g, $1, 1, 1, now(), 0, false, false FROM generate_series(1, 250) g`, f.owner)
	f.exec(`INSERT INTO reply_run_contexts (run_id, owner_id, chat_id, expires_at)
		SELECT 10000 + g, $1, 1, now() - interval '1 second' FROM generate_series(1, 250) g`, f.owner)
	tx := f.tx()
	f.in(tx, `SELECT 1 FROM reply_run_contexts WHERE run_id IN (10001, 10002, 10150) FOR UPDATE`)
	if err := f.svc.cleanContexts(ctx); err != nil {
		t.Fatal(err)
	}
	if n := f.contexts(); n != 3 {
		t.Fatalf("%d contexts left, want the 3 locked", n)
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.cleanContexts(ctx); err != nil || f.contexts() != 0 {
		t.Fatalf("%d contexts left, %v", f.contexts(), err)
	}
}

// The previous binary locks its run (and, by the trigger, the context)
// before the chat: hiding the chat meanwhile must not wait for it.
func TestHidingDoesNotWaitForAContextBeingRemoved(t *testing.T) {
	f := newFixture(t)
	f.post(dmChat, f.peer, "hỏi", 0)
	b := f.begin(dmChat, false)
	old := f.tx()
	f.in(old, `UPDATE reply_analysis_runs SET finished_at = now() WHERE id = $1`, b.GetRunId())
	hiding := f.tx()
	f.in(hiding, `SET LOCAL lock_timeout = '2s'`)
	f.in(hiding, `SELECT 1 FROM chats WHERE id = $1 FOR UPDATE`, dmChat)
	waits := async(func() error {
		_, err := old.Exec(context.Background(), `SELECT 1 FROM chats WHERE id = $1 FOR KEY SHARE`, dmChat)
		return err
	})
	f.waitBlocked(1)
	f.in(hiding, `UPDATE chat_members SET hidden_from_ai = true WHERE chat_id = $1 AND user_id = $2`, dmChat, f.owner)
	if err := hiding.Commit(context.Background()); err != nil {
		t.Fatal(err)
	}
	finished(t, "the previous binary's result", waits)
	if err := old.Commit(context.Background()); err != nil || f.contexts() != 0 {
		t.Fatalf("%d contexts left, %v", f.contexts(), err)
	}
}

// A person erased while a result is being stored takes only their own part
// of it with them.
func TestResultSurvivesAPersonErasedMeanwhile(t *testing.T) {
	f := newFixture(t)
	f.profile(f.peer)
	f.profile(f.mate)
	f.post(groupChat, f.peer, "hỏi", 0)
	b := f.begin(groupChat, false)
	erasing := f.tx()
	f.in(erasing, `UPDATE users SET deleted_at = now() WHERE id = $1`, f.peer)
	var out *appv1.PutChatAnalysisResponse
	done := async(func() error {
		var err error
		out, err = f.put(groupChat, b, func(m *appv1.PutChatAnalysisRequest) {
			for _, id := range []int64{f.mate, f.peer} {
				m.ProfileUpdates = append(m.ProfileUpdates, &appv1.ContactAIUpdate{UserId: id, AiSummary: "AI viết"})
				m.OpenItems = append(m.OpenItems, &appv1.FoundOpenItem{UserId: id, Text: "việc",
					Direction: appv1.OpenItemDirection_OPEN_ITEM_DIRECTION_OWNER_OWES})
			}
		})
		return err
	})
	f.waitBlocked(1)
	if err := erasing.Commit(context.Background()); err != nil {
		t.Fatal(err)
	}
	finished(t, "the result", done)
	if !out.GetStored() || f.count(`SELECT count(*) FROM contact_open_items WHERE profile_user_id = $1`, f.mate) != 1 ||
		f.count(`SELECT count(*) FROM contact_profiles WHERE ai_summary <> ''`) != 1 || f.count(`SELECT count(*) FROM contact_open_items`) != 1 {
		t.Fatalf("stored %v; the other person's part is not as expected", out)
	}
}

// A hidden chat being deleted and a result of another chat lock the same
// profiles in the same order.
func TestDeletedHiddenChatAndResultDoNotDeadlock(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.profile(f.peer)
	f.profile(f.mate)
	f.exec(`UPDATE contact_profiles SET ai_summary = 'x', ai_source_chats = ARRAY[$1::bigint]`, plainChat)
	// The higher person's row first on disk, for a scan in that order.
	f.exec(`UPDATE contact_profiles SET notes = 'x' WHERE user_id = $1`, f.peer)
	f.exec(`INSERT INTO chat_members (chat_id, user_id, hidden_from_ai) VALUES ($1, $2, true)`, plainChat, f.owner)
	f.exec(`ANALYZE contact_profiles`)
	f.post(groupChat, f.peer, "hỏi", 0)
	b := f.begin(groupChat, false)

	pin := f.tx()
	f.in(pin, `SELECT 1 FROM contact_profiles WHERE user_id = $1 FOR UPDATE`, f.peer)
	put := async(func() error {
		_, err := f.put(groupChat, b, func(m *appv1.PutChatAnalysisRequest) {
			m.ProfileUpdates = []*appv1.ContactAIUpdate{{UserId: f.mate, AiSummary: "AI"}, {UserId: f.peer, AiSummary: "AI"}}
		})
		return err
	})
	f.waitBlocked(1)
	deleting := async(func() error {
		_, err := f.st.Pool().Exec(ctx, `DELETE FROM chat_members WHERE chat_id = $1 AND user_id = $2`, plainChat, f.owner)
		return err
	})
	f.waitBlocked(2)
	// Both wait for the lowest person and hold no other.
	probe := f.tx()
	f.in(probe, `SELECT 1 FROM contact_profiles WHERE user_id = $1 FOR UPDATE NOWAIT`, f.mate)
	if err := errors.Join(probe.Rollback(ctx), pin.Rollback(ctx)); err != nil {
		t.Fatal(err)
	}
	finished(t, "the result", put)
	finished(t, "the deletion", deleting)
	if n := f.count(`SELECT count(*) FROM contact_profiles WHERE ai_withheld`); n != 2 {
		t.Fatalf("%d profiles withheld, want 2", n)
	}
}

// Removing a profile may wait for an item whose reminder is being sent;
// nothing else of the owner waits with it.
func TestDeletingAProfileDoesNotHoldUpTheOwner(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.profile(f.peer)
	f.exec(`INSERT INTO contact_open_items (owner_id, profile_user_id, chat_id, text, direction) VALUES ($1, $2, $3, 'việc', 'owner_owes')`,
		f.owner, f.peer, dmChat)
	f.post(groupChat, f.mate, "hỏi", 0)
	sending := f.tx()
	f.in(sending, `SELECT 1 FROM contact_open_items FOR UPDATE`)
	deleting := async(func() error { return f.svc.DeleteContactProfile(ctx, f.owner, f.peer) })
	f.waitBlocked(1)
	finished(t, "a run in another chat", async(func() error {
		b, err := f.svc.BeginChatAnalysis(ctx, f.owner, Begin{MachineID: 1, ChatID: groupChat})
		if err != nil {
			return err
		}
		_, err = f.put(groupChat, b, nil)
		return err
	}))
	if err := sending.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	finished(t, "the removal", deleting)
	if f.count(`SELECT count(*) FROM contact_profiles`)+f.count(`SELECT count(*) FROM contact_open_items`) != 0 {
		t.Fatal("the profile or its item is still there")
	}
}

// A reminder locks its items by id before it marks them, as removing their
// profiles does, whatever order a scan would take them in.
func TestRemindingLocksItemsInOrder(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.profile(f.peer)
	f.exec(`INSERT INTO contact_open_items (owner_id, profile_user_id, chat_id, text, direction, due_at)
		SELECT $1, $2, $3, 'việc ' || g, 'owner_owes', $4 FROM generate_series(1, 5) g`, f.owner, f.peer, dmChat, f.clock.Add(-time.Hour))
	// The first item's row last on disk.
	f.exec(`UPDATE contact_open_items SET text = 'x' WHERE id = (SELECT min(id) FROM contact_open_items)`)
	f.exec(`ANALYZE contact_open_items`)
	var first, last int64
	if err := f.st.Pool().QueryRow(ctx, `SELECT min(id), max(id) FROM contact_open_items`).Scan(&first, &last); err != nil {
		t.Fatal(err)
	}
	items := make([]overdueItem, 0, 5)
	for id := first; id <= last; id++ {
		items = append(items, overdueItem{ID: id, Owner: f.owner, ChatID: dmChat})
	}
	pin := f.tx()
	f.in(pin, `SELECT 1 FROM contact_open_items WHERE id = $1 FOR UPDATE`, first)
	reminding, cancel := context.WithCancel(ctx)
	r := &Reminders{s: f.svc}
	done := async(func() error { return r.remindOwner(reminding, f.owner, items) })
	f.waitBlocked(1)
	probe := f.tx()
	f.in(probe, `SELECT 1 FROM contact_open_items WHERE id > $1 FOR UPDATE NOWAIT`, first)
	cancel()
	if err := <-done; err == nil {
		t.Fatal("reminded while an item was held")
	}
}

// A form is saved over the profile it was made from only.
func TestUpsertExpectsTheRevisionItWasMadeFrom(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	save := func(expected *int64, notes string) (*appv1.ContactProfile, error) {
		return f.svc.UpsertContactProfile(ctx, f.owner, &appv1.UpsertContactProfileRequest{
			UserId: f.peer, Role: appv1.ContactRole_CONTACT_ROLE_BOSS, Notes: notes, ExpectedRevision: expected})
	}
	refused := func(what string, expected int64) {
		t.Helper()
		before := f.count(`SELECT coalesce(sum(revision), 0) FROM contact_profiles`)
		if _, err := save(&expected, "không ghi"); !errors.Is(err, ErrProfileChanged) {
			t.Fatalf("%s: %v", what, err)
		}
		if after := f.count(`SELECT coalesce(sum(revision), 0) FROM contact_profiles`); after != before {
			t.Fatalf("%s: the profile was written", what)
		}
	}
	refused("a removed profile", 7)
	first, err := save(new(int64(0)), "một")
	if err != nil || first.GetRevision() == 0 {
		t.Fatal(first, err)
	}
	refused("already added", 0)
	second, err := save(first.Revision, "hai")
	if err != nil || second.GetRevision() <= first.GetRevision() {
		t.Fatal(second, err)
	}
	refused("an older form", first.GetRevision())
	if third, err := save(nil, "ba"); err != nil || third.GetNotes() != "ba" {
		t.Fatalf("an older client: %v, %v", third, err)
	}
	if err := f.svc.DeleteContactProfile(ctx, f.owner, f.peer); err != nil {
		t.Fatal(err)
	}
	refused("removed meanwhile", second.GetRevision())
	if again, err := save(new(int64(0)), "lại"); err != nil || again.GetRevision() <= second.GetRevision() {
		t.Fatalf("added again: %v, %v", again, err)
	}

	// Many at once, from the same revision and for a new profile: one wins.
	for _, expected := range []int64{f.peerProfile().GetRevision(), 0} {
		if expected == 0 {
			f.exec(`DELETE FROM contact_profiles`)
		}
		var wg sync.WaitGroup
		results := make(chan error, 8)
		for range cap(results) {
			wg.Go(func() { _, err := save(&expected, "cùng lúc"); results <- err })
		}
		wg.Wait()
		close(results)
		won := 0
		for err := range results {
			if err == nil {
				won++
			} else if !errors.Is(err, ErrProfileChanged) {
				t.Fatal(err)
			}
		}
		if won != 1 {
			t.Fatalf("from %d: %d saved, want 1", expected, won)
		}
	}
}

// Any write counts, the previous binary's too; only adding a profile makes
// another incarnation, whatever a write says.
func TestEveryWriteChangesTheRevision(t *testing.T) {
	f := newFixture(t)
	f.profile(f.peer)
	version := func() (rev, inc int64) {
		t.Helper()
		if err := f.st.Pool().QueryRow(context.Background(), `SELECT revision, incarnation FROM contact_profiles`).Scan(&rev, &inc); err != nil {
			t.Fatal(err)
		}
		return rev, inc
	}
	rev, inc := version()
	f.exec(`UPDATE contact_profiles SET notes = 'x', incarnation = 999, revision = 999`)
	if r, i := version(); r == rev || r == 999 || i != inc {
		t.Fatalf("after a write: %d, %d; before %d, %d", r, i, rev, inc)
	}
	f.profile(f.peer)
	if _, i := version(); i != inc {
		t.Fatalf("saving made another incarnation")
	}
	f.exec(`DELETE FROM contact_profiles`)
	f.profile(f.peer)
	if _, i := version(); i == inc {
		t.Fatal("adding again kept the incarnation")
	}
}

// The edit counts by when it is written, not by when its transaction began.
func TestEditBegunBeforeTheRunWrittenAfterIt(t *testing.T) {
	f := newFixture(t)
	f.profile(f.peer)
	f.post(dmChat, f.peer, "hỏi", 0)
	editing := f.tx()
	f.in(editing, `SELECT now()`)
	b := f.begin(dmChat, false)
	f.in(editing, `UPDATE contact_profiles SET ai_summary = 'chủ viết', updated_at = now()`)
	if err := editing.Commit(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := f.put(dmChat, b, learnt(f, "AI viết", "việc")); err != nil {
		t.Fatal(err)
	}
	if got := f.peerProfile().GetAiSummary(); got != "chủ viết" {
		t.Fatalf("summary = %q", got)
	}
}

// Who waits is the sender of the newest waiting message, in a group only of
// those that mention or answer the owner.
func TestNewestPendingSender(t *testing.T) {
	f := newFixture(t)
	want := func(chatID, sender int64) {
		t.Helper()
		got, err := f.svc.GetChatAnalysis(context.Background(), f.owner, chatID)
		if err != nil || got.GetNewestPendingFromId() != sender {
			t.Fatalf("chat %d: %d, %v, want %d", chatID, got.GetNewestPendingFromId(), err, sender)
		}
	}
	want(dmChat, 0)
	f.post(dmChat, f.peer, "hỏi", 0)
	want(dmChat, f.peer)
	mine := f.post(groupChat, f.owner, "tin của tôi", 0)
	f.post(groupChat, f.peer, "trả lời", mine)
	f.post(groupChat, f.mate, "nói chuyện khác", 0)
	want(groupChat, f.peer)
	f.post(groupChat, f.mate, "trả lời", mine)
	want(groupChat, f.mate)
	if _, err := f.put(groupChat, f.begin(groupChat, false), nil); err != nil {
		t.Fatal(err)
	}
	want(groupChat, 0)
}

// A transaction ended by a deadlock runs again, counted once; any other
// failure does not.
func TestDeadlockIsRetried(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	tries := 0
	err := f.svc.inTx(ctx, f.owner, func(tx pgx.Tx) error {
		tries++
		f.in(tx, `INSERT INTO reply_analysis_runs (owner_id, chat_id, machine_id, day, visible_from_seq, opus, deep)
			VALUES ($1, 1, 1, now(), 0, false, false)`, f.owner)
		if tries < 3 {
			return &pgconn.PgError{Code: "40P01"}
		}
		return nil
	})
	if err != nil || tries != 3 || f.openRuns() != 1 {
		t.Fatalf("%d tries, %d runs, %v", tries, f.openRuns(), err)
	}
	for code, want := range map[string]int{"40P01": 3, "23505": 1} {
		tries = 0
		if err := f.svc.inTx(ctx, f.owner, func(pgx.Tx) error { tries++; return &pgconn.PgError{Code: code} }); err == nil || tries != want {
			t.Fatalf("%s: %d tries, %v, want %d", code, tries, err, want)
		}
	}
}
