package replyassist

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
)

// item adds an open item of the owner about person in chatID, due at due
// (zero: none), with status; its id.
func (f *fixture) item(person, chatID int64, text string, due time.Time, status string) int64 {
	f.t.Helper()
	var dueAt *time.Time
	if !due.IsZero() {
		dueAt = &due
	}
	var id int64
	if err := f.st.Pool().QueryRow(context.Background(), `
		INSERT INTO contact_open_items (owner_id, profile_user_id, chat_id, text, direction, due_at, status)
		VALUES ($1, $2, $3, $4, 'owner_owes', $5, $6) RETURNING id`, f.owner, person, chatID, text, dueAt, status).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

func (f *fixture) reminded(id int64) bool {
	f.t.Helper()
	return f.count(`SELECT count(*) FROM contact_open_items WHERE id = $1 AND reminded_at IS NOT NULL`, id) == 1
}

// Overdue open items are reminded once each, the items of a pass in one
// message at the inbox level now; closed items, items not due yet and items
// of a chat hidden from AI are not.
func TestOverdueItemsAreRemindedOnceInOneMessage(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	r, n := f.newReminders(t)
	f.exec(`INSERT INTO contact_profiles (owner_id, user_id, app, display_name, role) VALUES ($1, $2, 'telegram', 'Anh Hùng', 'boss'),
		($1, $3, 'telegram', '', 'colleague')`, f.owner, f.peer, f.mate)
	now := f.clock
	report := f.item(f.peer, dmChat, "Gửi báo cáo tháng", now.Add(-2*time.Hour), "open")
	quote := f.item(f.mate, groupChat, "Báo giá máy chủ", now.Add(-time.Minute), "open")
	later := f.item(f.peer, dmChat, "Họp dự án", now.Add(time.Hour), "open")
	done := f.item(f.peer, dmChat, "Đã xong", now.Add(-time.Hour), "done")
	dismissed := f.item(f.peer, dmChat, "Bỏ qua", now.Add(-time.Hour), "dismissed")
	undated := f.item(f.peer, dmChat, "Không hạn", time.Time{}, "open")

	if err := r.RemindOverdue(ctx); err != nil {
		t.Fatal(err)
	}
	sent := n.take()
	if len(sent) != 1 {
		t.Fatalf("messages = %q", sent)
	}
	msg := sent[0]
	for _, want := range []string{"2 việc đã quá hạn:", "• Việc với Anh Hùng: Gửi báo cáo tháng, hạn 08:00 29/11/2026",
		"• Việc với mate: Báo giá máy chủ, hạn 09:59 29/11/2026", "https://chat.example/c/1001", "https://chat.example/c/1002"} {
		if !strings.Contains(msg, want) {
			t.Errorf("message lacks %q:\n%s", want, msg)
		}
	}
	if strings.Index(msg, "Gửi báo cáo") > strings.Index(msg, "Báo giá") {
		t.Error("the oldest due item is not first")
	}
	if n.raised != 1 || len(n.pushes) != 1 || n.pushes[0].ChatID != noticeChat || n.pushes[0].Title != "Trợ lý" {
		t.Fatalf("raised %d, pushes %+v", n.raised, n.pushes)
	}
	for id, want := range map[int64]bool{report: true, quote: true, later: false, done: false, dismissed: false, undated: false} {
		if f.reminded(id) != want {
			t.Errorf("item %d reminded = %v", id, !want)
		}
	}

	// Never twice.
	if err := r.RemindOverdue(ctx); err != nil || len(n.take()) != 0 {
		t.Fatalf("second pass sent again: %v", err)
	}

	// One item due later: its own message, without a list.
	f.clock = now.Add(2 * time.Hour)
	n.read()
	if err := r.RemindOverdue(ctx); err != nil {
		t.Fatal(err)
	}
	if sent := n.take(); len(sent) != 1 || sent[0] != "Việc với Anh Hùng: Họp dự án, hạn 11:00 29/11/2026\nhttps://chat.example/c/1001" {
		t.Fatalf("single reminder = %q", sent)
	}
	if n.raised != 2 || len(n.pushes) != 2 {
		t.Fatalf("raised %d, pushes %d", n.raised, len(n.pushes))
	}

	// A chat hidden from AI keeps its items unreminded.
	f.exec(`UPDATE chat_members SET hidden_from_ai = true WHERE chat_id = $1 AND user_id = $2`, groupChat, f.owner)
	hidden := f.item(f.mate, groupChat, "Việc nhóm ẩn", f.clock.Add(-time.Minute), "open")
	if err := r.RemindOverdue(ctx); err != nil || len(n.take()) != 0 || f.reminded(hidden) {
		t.Fatalf("hidden chat item reminded: %v", err)
	}
}

// A failed send leaves the items for the next pass, which sends with the
// same random_id; an owner who blocked the assistant is not retried; without
// an assistant nothing is read.
func TestOverdueRemindersRetryAfterAFailedSend(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	r, n := f.newReminders(t)
	f.exec(`INSERT INTO contact_profiles (owner_id, user_id, app, role) VALUES ($1, $2, 'telegram', 'colleague')`, f.owner, f.peer)

	n.bot = 0
	first := f.item(f.peer, dmChat, "Việc một", f.clock.Add(-time.Hour), "open")
	if err := r.RemindOverdue(ctx); err != nil || f.reminded(first) {
		t.Fatalf("without assistant: %v, reminded %v", err, f.reminded(first))
	}

	n.bot = 77
	n.sendErr = connect.NewError(connect.CodeUnavailable, errors.New("down"))
	if err := r.RemindOverdue(ctx); err != nil {
		t.Fatal(err)
	}
	if f.reminded(first) || n.raised != 0 {
		t.Fatal("a failed send marked the item")
	}
	n.sendErr = nil
	if err := r.RemindOverdue(ctx); err != nil || f.reminded(first) {
		t.Fatalf("its claim was taken before its time: %v", err)
	}
	f.late()
	if err := r.RemindOverdue(ctx); err != nil || !f.reminded(first) || len(n.take()) != 1 {
		t.Fatalf("retry: %v", err)
	}

	n.sendErr = errBlocked
	second := f.item(f.peer, dmChat, "Việc hai", f.clock.Add(-time.Hour), "open")
	if err := r.RemindOverdue(ctx); err != nil || !f.reminded(second) || n.raised != 1 {
		t.Fatalf("blocked: %v, reminded %v, raised %d", err, f.reminded(second), n.raised)
	}
}

func TestOverdueTextListsAtMostTenItems(t *testing.T) {
	due := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	items := make([]overdueItem, 12)
	for i := range items {
		items[i] = overdueItem{ID: int64(i + 1), ChatID: 5, Name: "Lan", Text: strings.Repeat("x", 300), Due: due}
	}
	text := overdueText(reminderCopyOf("vi"), "https://chat.example", items)
	if strings.Count(text, "• ") != overdueShown || !strings.HasSuffix(text, "…và 2 việc khác") {
		t.Fatalf("text = %s", text)
	}
	if !strings.Contains(text, "hạn 17:00 29/11/2026") || strings.Contains(text, strings.Repeat("x", overdueTextMax+1)) {
		t.Fatalf("date or excerpt wrong: %s", text)
	}
	if en := overdueText(reminderCopyOf("en"), "o", items[:1]); en != "With Lan: "+strings.Repeat("x", overdueTextMax)+"…, due Nov 29, 2026 17:00\no/c/5" {
		t.Fatalf("en = %q", en)
	}
	if reminderCopyOf("fr").overdueItem != reminderCopies["vi"].overdueItem {
		t.Fatal("unknown language is not Vietnamese")
	}
	if noticeRandomID("overdue", 1, 2) == noticeRandomID("overdue", 1, 3) || noticeRandomID("cap", 1) <= 0 {
		t.Fatal("random ids")
	}
}
