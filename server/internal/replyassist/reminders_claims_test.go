package replyassist

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/botapi"
)

// sender sends as the assistant the way botapi does: a random_id sent
// before gives the first message back, whatever the text.
type sender struct {
	sent map[int64]string
	// calls counts the sends, also those that gave a message back.
	calls int
	// hold runs while a message is being sent.
	hold func()
	// before and after fail the next send, before or after the message is
	// out.
	before, after error
}

func (s *sender) SendAsSystemBot(_ context.Context, _ int64, m botapi.OutgoingMessage) (*appv1.Message, error) {
	s.calls++
	if s.hold != nil {
		s.hold()
	}
	if err := s.before; err != nil {
		s.before = nil
		return nil, err
	}
	if _, ok := s.sent[m.RandomID]; !ok {
		s.sent[m.RandomID] = m.Text
	}
	if err := s.after; err != nil {
		s.after = nil
		return nil, err
	}
	return &appv1.Message{}, nil
}

// texts are the messages that are out.
func (s *sender) texts() string {
	var out []string
	for _, text := range s.sent {
		out = append(out, text)
	}
	slices.Sort(out)
	return strings.Join(out, "\n---\n")
}

func (f *fixture) claims(t *testing.T) (*Reminders, *sender) {
	t.Helper()
	r, n := f.newReminders(t)
	s := &sender{sent: map[int64]string{}}
	n.bot = 1
	r.deps.Bot = s
	f.profile(f.peer)
	return r, s
}

// late makes every claim late.
func (f *fixture) late() {
	f.t.Helper()
	f.exec(`UPDATE contact_open_items SET remind_claimed_at = remind_claimed_at - interval '3 minutes' WHERE remind_claimed_at IS NOT NULL`)
}

func (f *fixture) pass(r *Reminders) {
	f.t.Helper()
	if err := r.RemindOverdue(context.Background()); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) claimedItems() int {
	f.t.Helper()
	return f.count(`SELECT count(*) FROM contact_open_items WHERE coalesce(remind_batch::text, remind_claimed_at::text, remind_due_at::text) IS NOT NULL`)
}

// Nothing is locked while the message is sent: the owner can change the
// item, clear the history and remove the profile.
func TestNothingWaitsForAReminderBeingSent(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	r, out := f.claims(t)
	id := f.item(f.peer, dmChat, "Gửi báo cáo", f.clock.Add(-time.Hour), "open")
	out.hold = func() {
		ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		if _, err := f.svc.UpdateOpenItem(ctx, f.owner, &appv1.UpdateOpenItemRequest{Id: id, Text: new("Gửi lại")}); err != nil {
			t.Errorf("changing the item: %v", err)
		}
		if _, err := f.st.Pool().Exec(ctx, `UPDATE chat_members SET visible_from_seq = 5 WHERE chat_id = $1 AND user_id = $2`, dmChat, f.owner); err != nil {
			t.Errorf("clearing the history: %v", err)
		}
		if err := f.svc.DeleteContactProfile(ctx, f.owner, f.peer); err != nil {
			t.Errorf("removing the profile: %v", err)
		}
	}
	f.pass(r)
	if !strings.Contains(out.texts(), "Gửi báo cáo") || f.count(`SELECT count(*) FROM contact_open_items`) != 0 {
		t.Fatalf("sent %q", out.texts())
	}
}

// Whenever it fails, a reminder goes out once, for the items it claimed.
func TestFailedRemindersAreSentOnce(t *testing.T) {
	for name, fail := range map[string]func(f *fixture, out *sender){
		"before the message": func(_ *fixture, out *sender) { out.before = errors.New("down") },
		"after the message":  func(_ *fixture, out *sender) { out.after = errors.New("down") },
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			r, out := f.claims(t)
			first := f.item(f.peer, dmChat, "Việc một", f.clock.Add(-2*time.Hour), "open")
			second := f.item(f.peer, dmChat, "Việc hai", f.clock.Add(-time.Hour), "open")
			fail(f, out)
			f.pass(r)
			if f.reminded(first) || f.reminded(second) {
				t.Fatal("marked although sending failed")
			}
			// A new item is another message, and the claim is not taken
			// before its time.
			third := f.item(f.peer, dmChat, "Việc ba", f.clock.Add(-time.Minute), "open")
			f.pass(r)
			if f.reminded(first) || !f.reminded(third) {
				t.Fatal("the new item did not go alone")
			}
			f.late()
			f.pass(r)
			f.late()
			f.pass(r)
			if !f.reminded(first) || !f.reminded(second) || f.claimedItems() != 0 {
				t.Fatal("not completed")
			}
			if got := out.texts(); len(out.sent) != 2 || strings.Count(got, "Việc một") != 1 || strings.Count(got, "Việc hai") != 1 || strings.Count(got, "Việc ba") != 1 {
				t.Fatalf("sent %d: %q", len(out.sent), got)
			}
		})
	}
}

// The message is out, the claim is not completed, and one item is put off
// to a time that comes before the claim is taken again: the first message
// says nothing of it, so it gets one of its own.
func TestItemPutOffAfterItsMessageIsRemindedAgain(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	r, out := f.claims(t)
	moved := f.item(f.peer, dmChat, "Việc dời", f.clock.Add(-2*time.Hour), "open")
	kept := f.item(f.peer, dmChat, "Việc giữ", f.clock.Add(-time.Hour), "open")
	out.after = errors.New("down")
	f.pass(r)
	due := f.clock.Add(time.Hour)
	if _, err := f.svc.UpdateOpenItem(ctx, f.owner, &appv1.UpdateOpenItemRequest{Id: moved, DueAt: new(due.Unix())}); err != nil {
		t.Fatal(err)
	}
	f.clock = f.clock.Add(2 * time.Hour)
	f.late()
	f.pass(r)
	if !f.reminded(moved) || !f.reminded(kept) || f.claimedItems() != 0 {
		t.Fatal("not all reminded")
	}
	if got := out.texts(); len(out.sent) != 2 || strings.Count(got, "Việc dời") != 2 || strings.Count(got, "Việc giữ") != 1 || !strings.Contains(got, "hạn 11:00 29/11/2026") {
		t.Fatalf("sent %d: %q", len(out.sent), got)
	}
}

// Setting the due time an item already has is no new reminder; a new one
// while the message is being sent is.
func TestDueTimeChangedWhileTheMessageIsSent(t *testing.T) {
	for _, change := range []time.Duration{0, time.Hour} {
		f := newFixture(t)
		r, out := f.claims(t)
		due := f.clock.Add(-2 * time.Hour)
		id := f.item(f.peer, dmChat, "Việc", due, "open")
		out.hold = func() {
			out.hold = nil
			if _, err := f.svc.UpdateOpenItem(context.Background(), f.owner, &appv1.UpdateOpenItemRequest{Id: id, DueAt: new(due.Add(change).Unix())}); err != nil {
				t.Error(err)
			}
		}
		f.pass(r)
		if f.reminded(id) != (change == 0) {
			t.Fatalf("put off by %v: reminded %v", change, f.reminded(id))
		}
		f.pass(r)
		if want := 1 + int(change/time.Hour); len(out.sent) != want || !f.reminded(id) {
			t.Fatalf("put off by %v: %d messages", change, len(out.sent))
		}
	}
}

// A late claim is taken again whole: it waits for an item being changed
// rather than leave it out, and only one of two processes takes it.
func TestLateClaimWaitsForAllOfItsItems(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	r, out := f.claims(t)
	first := f.item(f.peer, dmChat, "Việc một", f.clock.Add(-2*time.Hour), "open")
	second := f.item(f.peer, dmChat, "Việc hai", f.clock.Add(-time.Hour), "open")
	out.before = errors.New("down")
	f.pass(r)
	f.late()
	changing := f.tx()
	f.in(changing, `UPDATE contact_open_items SET text = 'Việc hai đã sửa' WHERE id = $1`, second)
	a := async(func() error { return r.RemindOverdue(ctx) })
	f.waitBlocked(1)
	b := async(func() error { return (&Reminders{s: f.svc, deps: r.deps}).RemindOverdue(ctx) })
	f.waitBlocked(2)
	if err := changing.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	finished(t, "one process", a)
	finished(t, "the other", b)
	// The failed one and one more.
	if got := out.texts(); out.calls != 2 || len(out.sent) != 1 || !strings.Contains(got, "Việc một") || !strings.Contains(got, "Việc hai đã sửa") || !f.reminded(first) || !f.reminded(second) {
		t.Fatalf("sent %d: %q", len(out.sent), got)
	}
}

// An item closed leaves its late claim; closed and opened again, it stays.
func TestClosedItemLeavesALateClaim(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	r, out := f.claims(t)
	closed := f.item(f.peer, dmChat, "Việc đóng", f.clock.Add(-2*time.Hour), "open")
	reopened := f.item(f.peer, dmChat, "Việc mở lại", f.clock.Add(-time.Hour), "open")
	out.before = errors.New("down")
	f.pass(r)
	set := func(id int64, status appv1.OpenItemStatus) {
		if _, err := f.svc.UpdateOpenItem(ctx, f.owner, &appv1.UpdateOpenItemRequest{Id: id, Status: status}); err != nil {
			t.Fatal(err)
		}
	}
	set(closed, appv1.OpenItemStatus_OPEN_ITEM_STATUS_DONE)
	set(reopened, appv1.OpenItemStatus_OPEN_ITEM_STATUS_DONE)
	set(reopened, appv1.OpenItemStatus_OPEN_ITEM_STATUS_OPEN)
	f.late()
	f.pass(r)
	if got := out.texts(); len(out.sent) != 1 || strings.Contains(got, "Việc đóng") || !strings.Contains(got, "Việc mở lại") || f.reminded(closed) || !f.reminded(reopened) || f.claimedItems() != 0 {
		t.Fatalf("sent %d: %q, %d claimed", len(out.sent), got, f.claimedItems())
	}
}

// A chat hidden while the claim waits for an item is not reminded of.
func TestChatHiddenWhileAReminderWaits(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	r, out := f.claims(t)
	id := f.item(f.peer, groupChat, "Việc", f.clock.Add(-time.Hour), "open")
	changing := f.tx()
	f.in(changing, `UPDATE contact_open_items SET text = 'Việc sửa' WHERE id = $1`, id)
	reminding := async(func() error { return r.RemindOverdue(ctx) })
	f.waitBlocked(1)
	f.member(groupChat, f.owner, "hidden_from_ai = true")
	if err := changing.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	finished(t, "the reminder", reminding)
	if len(out.sent) != 0 || f.reminded(id) || f.claimedItems() != 0 {
		t.Fatalf("sent %q", out.texts())
	}
}

// What AI may not read is only said to be overdue: no text, name, or id of
// a person or chat. The rest is as ever, with the names of now.
func TestRemindersOfWhatAIMayNotRead(t *testing.T) {
	overdue := func(f *fixture, chatID, about int64, named ...int64) int64 {
		id := f.item(about, chatID, "Việc bí mật", f.clock.Add(-time.Hour), "open")
		f.exec(`UPDATE contact_open_items SET name_refs = $2 WHERE id = $1`, id, append([]int64{}, named...))
		return id
	}
	for name, c := range map[string]struct {
		set   func(f *fixture) int64
		shown bool
	}{
		"nothing hidden": {func(f *fixture) int64 { return overdue(f, groupChat, f.mate, f.peer) }, true},
		"its text names someone hidden": {func(f *fixture) int64 {
			f.member(dmChat, f.owner, "hidden_from_ai = true")
			return overdue(f, groupChat, f.mate, f.peer)
		}, false},
		"it is about someone hidden": {func(f *fixture) int64 {
			f.member(dmChat, f.owner, "hidden_from_ai = true")
			return overdue(f, groupChat, f.peer)
		}, false},
		"its text names someone removed": {func(f *fixture) int64 { return overdue(f, groupChat, f.mate, 1<<40) }, false},
		"its history was cleared": {func(f *fixture) int64 {
			id := overdue(f, groupChat, f.mate)
			f.member(groupChat, f.owner, "visible_from_seq = 3")
			return id
		}, false},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			r, out := f.claims(t)
			f.profile(f.mate)
			id := c.set(f)
			f.pass(r)
			got := out.texts()
			if !f.reminded(id) || len(out.sent) != 1 {
				t.Fatalf("not reminded: %q", got)
			}
			if c.shown != strings.Contains(got, "Việc bí mật") {
				t.Fatalf("sent %q", got)
			}
			if !c.shown && got != "Bạn có một việc đã quá hạn, hạn 09:00 29/11/2026\nhttps://chat.example/contacts" {
				t.Fatalf("sent %q", got)
			}
		})
	}
}

// Names are those of now, put in before the text is cut.
func TestReminderShowsNamesBeforeCutting(t *testing.T) {
	f := newFixture(t)
	r, out := f.claims(t)
	f.exec(`UPDATE contact_profiles SET display_name = 'Chị Lan'`)
	id := f.item(f.peer, dmChat, "x", f.clock.Add(-time.Hour), "open")
	f.exec(`UPDATE contact_open_items SET name_marks = true, text = repeat('a', 130) || ' {{u:' || $2::bigint || '}} ký' WHERE id = $1`, id, f.mate)
	f.pass(r)
	if got := out.texts(); !strings.Contains(got, "Việc với Chị Lan: ") || strings.Contains(got, "{{") || !strings.Contains(got, " mate") {
		t.Fatalf("sent %q", got)
	}
}

// Being stopped once the message is out still marks its items reminded.
func TestReminderIsCompletedWhileBeingStopped(t *testing.T) {
	f := newFixture(t)
	r, out := f.claims(t)
	id := f.item(f.peer, dmChat, "Việc", f.clock.Add(-time.Hour), "open")
	ctx, cancel := context.WithCancel(context.Background())
	out.hold = cancel
	if err := r.RemindOverdue(ctx); err != nil && !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if !f.reminded(id) || f.claimedItems() != 0 || len(out.sent) != 1 {
		t.Fatalf("%d messages, reminded %v", len(out.sent), f.reminded(id))
	}
}
