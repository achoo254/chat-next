package intelbot_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/botapi"
	"app.local/server/internal/botapi/wire"
	"app.local/server/internal/bottest"
	"app.local/server/internal/intelbot"
	"app.local/server/internal/kb"
)

const (
	triagePending = "🤖 Đang đối chiếu… Máy pc sẽ nhận việc trong khoảng một phút."
	triageFailed  = "Máy không trả lời kịp, bấm lại để thử."
	triageFooter  = "AI chỉ đề xuất, bạn tự quyết."
)

// machine registers a machine of owner named pc, running agent version.
func (w *world) machine(owner int64, n byte, version string) int64 {
	w.t.Helper()
	var id int64
	if err := w.env.Store.Pool().QueryRow(context.Background(), `
		INSERT INTO machines (tenant_id, user_id, name, os, arch, agent_version, public_key, secret_hash)
		VALUES ($1, $2, 'pc', 'linux', 'x64', $3, $4, $5) RETURNING id`,
		bottest.TenantID, owner, version, bytes.Repeat([]byte{n}, 32), bytes.Repeat([]byte{n + 100}, 32)).Scan(&id); err != nil {
		w.t.Fatal(err)
	}
	return id
}

// intelReader makes a new machine of owner the reader of the security news.
func (w *world) intelReader(owner int64, n byte, version string) int64 {
	w.t.Helper()
	id := w.machine(owner, n, version)
	if _, err := w.kb.SetIntelReader(context.Background(), kb.Viewer{UserID: owner}, id, ""); err != nil {
		w.t.Fatal(err)
	}
	return id
}

// hotWithButtons hands a hot item over and returns it and its message.
func (w *world) hotWithButtons(owner int64, key, text string) (int64, int64, *appv1.Message) {
	w.t.Helper()
	id := w.intel(owner, key, text, true, w.base.Add(-time.Hour))
	chatID := w.botChat(owner)
	msgs := w.waitBotMessages(owner, chatID, 1)
	return id, chatID, msgs[len(msgs)-1]
}

// jobsText is every triage job row as text, to look for what must not be kept.
func (w *world) jobsText() string {
	w.t.Helper()
	var out string
	if err := w.env.Store.Pool().QueryRow(context.Background(),
		`SELECT coalesce(string_agg(row_to_json(j)::text, ' '), '') FROM intel_bot_triage_jobs j`).Scan(&out); err != nil {
		w.t.Fatal(err)
	}
	return out
}

func (w *world) jobStatus(id int64) string {
	w.t.Helper()
	var status string
	if err := w.env.Store.Pool().QueryRow(context.Background(), `SELECT status FROM intel_bot_triage_jobs WHERE id = $1`, id).Scan(&status); err != nil {
		w.t.Fatal(err)
	}
	return status
}

// A press records one job; only the chosen machine of the owner takes it,
// with the item's text and the guide; its result replaces the status
// message and nothing of it is kept.
func TestTriageJobLifecycle(t *testing.T) {
	w := newWorld(t)
	ctx := context.Background()
	owner, other := w.env.User("owner"), w.env.User("other")
	machine := w.intelReader(owner, 1, "3.90.0")
	second := w.machine(owner, 2, "3.90.0")
	othersMachine := w.intelReader(other, 3, "3.90.0")
	id, chatID, hot := w.hotWithButtons(owner, "tri-item-0001", "Lỗ hổng mới trong thư viện ảnh")
	aiData := fmt.Sprintf("v1:ai:i:%d", id)
	if got := buttonData(hot); !slices.Equal(got, []string{fmt.Sprintf("v1:ri:%d", id), aiData}) {
		t.Fatalf("buttons %v", got)
	}

	if answer := w.press(owner, hot, aiData); answer != "" {
		t.Fatalf("answer %q", answer)
	}
	msgs := w.waitBotMessages(owner, chatID, 2)
	status := msgs[1]
	if status.GetText() != triagePending || status.GetReplyToSeq() != hot.GetSeq() {
		t.Fatalf("status %q reply to %d", status.GetText(), status.GetReplyToSeq())
	}
	if answer := w.press(owner, hot, aiData); answer != "Đang đối chiếu" {
		t.Fatalf("second press %q", answer)
	}
	if n := len(w.botMessages(owner, chatID)); n != 2 {
		t.Fatalf("%d messages after the second press", n)
	}

	// Another machine of the owner, and another owner's machine, get nothing.
	for _, c := range []struct{ owner, machine int64 }{{owner, second}, {other, othersMachine}, {other, machine}} {
		if _, ok, err := w.bot.ClaimTriage(ctx, c.owner, c.machine); ok || err != nil {
			t.Fatalf("owner %d machine %d took the job: %v", c.owner, c.machine, err)
		}
	}
	work, ok, err := w.bot.ClaimTriage(ctx, owner, machine)
	if err != nil || !ok {
		t.Fatalf("claim %v %v", ok, err)
	}
	if work.Kind != "intel" || !strings.Contains(work.Item, "Lỗ hổng mới trong thư viện ảnh") || !strings.Contains(work.Item, "CVE-2026-0001") ||
		work.Guide != kb.IntelTriageGuide || work.Notice != kb.IntelDataNotice || work.Language != "vi" || work.Lease != 10*time.Minute {
		t.Fatalf("work %+v", work)
	}
	if _, ok, _ := w.bot.ClaimTriage(ctx, owner, machine); ok {
		t.Fatal("a job taken twice")
	}

	// Only the machine that took it, for its owner, can answer.
	result := "Liên quan: có. Bằng chứng: package.json dùng thư viện ảnh, xem https://vendor.example.com/fix"
	for _, c := range []struct{ owner, machine int64 }{{owner, second}, {other, othersMachine}, {other, machine}} {
		if err := w.bot.FinishTriage(ctx, c.owner, c.machine, work.JobID, result, false); !errors.Is(err, intelbot.ErrTriageNotFound) {
			t.Fatalf("owner %d machine %d: %v", c.owner, c.machine, err)
		}
	}
	if err := w.bot.FinishTriage(ctx, owner, machine, work.JobID, result, false); err != nil {
		t.Fatal(err)
	}
	edited := w.message(owner, chatID, status.GetSeq())
	if !strings.HasPrefix(edited.GetText(), "🤖 Đối chiếu · pc\n\nLiên quan: có.") || !strings.HasSuffix(edited.GetText(), "\n\n"+triageFooter) ||
		len(edited.GetEntities()) != 0 {
		t.Fatalf("result message %q, entities %v", edited.GetText(), edited.GetEntities())
	}
	if w.jobStatus(work.JobID) != "done" {
		t.Fatal("job not done")
	}
	if rows := w.jobsText(); strings.Contains(rows, "Liên quan") || strings.Contains(rows, "thư viện") {
		t.Fatalf("text kept: %s", rows)
	}
	if err := w.bot.FinishTriage(ctx, owner, machine, work.JobID, result, false); !errors.Is(err, intelbot.ErrTriageNotFound) {
		t.Fatalf("answered twice: %v", err)
	}

	// Done, the item can be checked again.
	if answer := w.press(owner, hot, aiData); answer != "" {
		t.Fatalf("press after done %q", answer)
	}
	if again := w.waitBotMessages(owner, chatID, 3); again[2].GetText() != triagePending {
		t.Fatalf("second status %q", again[2].GetText())
	}
}

// A job not answered within its lease, one no machine took in 30 minutes
// and one the machine gave up on all end with "press again"; finished jobs
// go after a day.
func TestTriageExpiryAndFailure(t *testing.T) {
	w := newWorld(t)
	ctx := context.Background()
	owner := w.env.User("owner")
	machine := w.intelReader(owner, 1, "3.90.0")
	id, chatID, hot := w.hotWithButtons(owner, "exp-item-0001", "Tin một")
	w.press(owner, hot, fmt.Sprintf("v1:ai:i:%d", id))
	status := w.waitBotMessages(owner, chatID, 2)[1]
	work, ok, err := w.bot.ClaimTriage(ctx, owner, machine)
	if err != nil || !ok {
		t.Fatalf("claim %v %v", ok, err)
	}
	w.clock.set(w.base.Add(9 * time.Minute))
	if err := w.bot.SweepTriageOnce(ctx); err != nil {
		t.Fatal(err)
	}
	if w.message(owner, chatID, status.GetSeq()).GetText() != triagePending {
		t.Fatal("failed within the lease")
	}
	w.clock.set(w.base.Add(11 * time.Minute))
	if err := w.bot.SweepTriageOnce(ctx); err != nil {
		t.Fatal(err)
	}
	if got := w.message(owner, chatID, status.GetSeq()).GetText(); got != triageFailed {
		t.Fatalf("after the lease %q", got)
	}
	if err := w.bot.FinishTriage(ctx, owner, machine, work.JobID, "muộn", false); !errors.Is(err, intelbot.ErrTriageNotFound) {
		t.Fatalf("late result: %v", err)
	}

	// Not taken in 30 minutes.
	w.press(owner, hot, fmt.Sprintf("v1:ai:i:%d", id))
	unclaimed := w.waitBotMessages(owner, chatID, 3)[2]
	w.clock.set(w.base.Add(42 * time.Minute))
	if _, ok, _ := w.bot.ClaimTriage(ctx, owner, machine); ok {
		t.Fatal("a job 31 minutes old was taken")
	}
	if err := w.bot.SweepTriageOnce(ctx); err != nil {
		t.Fatal(err)
	}
	if got := w.message(owner, chatID, unclaimed.GetSeq()).GetText(); got != triageFailed {
		t.Fatalf("unclaimed %q", got)
	}

	// The machine gives up.
	w.press(owner, hot, fmt.Sprintf("v1:ai:i:%d", id))
	given := w.waitBotMessages(owner, chatID, 4)[3]
	work, ok, err = w.bot.ClaimTriage(ctx, owner, machine)
	if err != nil || !ok {
		t.Fatalf("claim %v %v", ok, err)
	}
	if err := w.bot.FinishTriage(ctx, owner, machine, work.JobID, "", true); err != nil {
		t.Fatal(err)
	}
	if got := w.message(owner, chatID, given.GetSeq()).GetText(); got != triageFailed {
		t.Fatalf("failed %q", got)
	}

	w.clock.set(w.base.Add(25 * time.Hour))
	if err := w.bot.SweepTriageOnce(ctx); err != nil {
		t.Fatal(err)
	}
	if rows := w.jobsText(); rows != "" {
		t.Fatalf("finished jobs kept: %s", rows)
	}
}

// Without a reader, with an old one or an offline one, the press answers
// why and records nothing; an item of someone else is not found; a bad
// result is refused.
func TestTriageNeedsAReadyReader(t *testing.T) {
	w := newWorld(t)
	ctx := context.Background()
	owner, other := w.env.User("owner"), w.env.User("other")
	id, chatID, hot := w.hotWithButtons(owner, "rdy-item-0001", "Tin cần máy")
	if got := buttonData(hot); len(got) != 1 {
		t.Fatalf("AI button without a reader: %v", got)
	}
	aiData := fmt.Sprintf("v1:ai:i:%d", id)
	pressCrafted := func(user, chat int64, n int64) {
		t.Helper()
		sent, err := w.api.SendAsSystemBot(ctx, w.bot.BotID(), botapi.OutgoingMessage{ChatID: chat, Text: "x", RandomID: 500 + n,
			ReplyMarkup: &wire.ReplyMarkup{InlineKeyboard: [][]wire.InlineButton{{{Text: "x", CallbackData: &aiData}}}}})
		if err != nil {
			t.Fatal(err)
		}
		if answer := w.press(user, sent, aiData); user == owner && answer != "" {
			t.Fatalf("answer %q", answer)
		} else if user != owner && answer != "Không tìm thấy tin" {
			t.Fatalf("other's answer %q", answer)
		}
	}
	lastText := func() string {
		msgs := w.botMessages(owner, chatID)
		return msgs[len(msgs)-1].GetText()
	}

	pressCrafted(owner, chatID, 1)
	if got := lastText(); !strings.HasPrefix(got, "Chưa chọn máy kéo tin") {
		t.Fatalf("no reader %q", got)
	}
	machine := w.intelReader(owner, 1, "3.86.9")
	pressCrafted(owner, chatID, 2)
	if got := lastText(); !strings.Contains(got, "cần bản tunelo mới hơn") {
		t.Fatalf("old reader %q", got)
	}
	if _, err := w.env.Store.Pool().Exec(ctx, `UPDATE machines SET agent_version = '3.87.0', last_seen_at = $2 WHERE id = $1`,
		machine, w.base.Add(-10*time.Minute)); err != nil {
		t.Fatal(err)
	}
	pressCrafted(owner, chatID, 3)
	if got := lastText(); !strings.Contains(got, "đang không trực tuyến") {
		t.Fatalf("offline reader %q", got)
	}
	if rows := w.jobsText(); rows != "" {
		t.Fatalf("jobs recorded: %s", rows)
	}
	w.intel(other, "oth-item-0001", "Tin của người khác", false, w.base.Add(-time.Hour))
	pressCrafted(other, w.botChat(other), 4)

	// Online now: a job, whose result must be plain text of a bounded size.
	if _, err := w.env.Store.Pool().Exec(ctx, `UPDATE machines SET last_seen_at = $2 WHERE id = $1`, machine, w.base); err != nil {
		t.Fatal(err)
	}
	pressCrafted(owner, chatID, 5)
	if got := lastText(); got != triagePending {
		t.Fatalf("ready reader %q", got)
	}
	work, ok, err := w.bot.ClaimTriage(ctx, owner, machine)
	if err != nil || !ok {
		t.Fatalf("claim %v %v", ok, err)
	}
	for _, bad := range []string{"", "  ", "a\x00b", strings.Repeat("x", intelbot.TriageResultMax+1)} {
		if err := w.bot.FinishTriage(ctx, owner, machine, work.JobID, bad, false); !errors.Is(err, intelbot.ErrTriageInvalid) {
			t.Fatalf("%q: %v", bad, err)
		}
	}
	if err := w.bot.FinishTriage(ctx, owner, machine, work.JobID, strings.Repeat("y", intelbot.TriageResultMax), false); err != nil {
		t.Fatal(err)
	}
}

// An architecture item of the daily digest is checked by the architecture
// reader, with its title and link.
func TestTriageArchItem(t *testing.T) {
	w := newWorld(t)
	ctx := context.Background()
	owner := w.env.User("owner")
	machine, source := w.archReader(owner, 1)
	w.arch(owner, machine, source, "arch-item-0001", "Mẫu A", 80, w.base.Add(-time.Hour))
	chatID := w.botChat(owner)
	if err := w.bot.DigestsOnce(ctx); err != nil {
		t.Fatal(err)
	}
	msgs := w.botMessages(owner, chatID)
	item := msgs[len(msgs)-1]
	data := buttonData(item)
	aiData := data[len(data)-1]
	if !strings.HasPrefix(aiData, "v1:ai:a:") {
		t.Fatalf("buttons %v", data)
	}
	if answer := w.press(owner, item, aiData); answer != "" {
		t.Fatalf("answer %q", answer)
	}
	w.waitBotMessages(owner, chatID, len(msgs)+1)
	work, ok, err := w.bot.ClaimTriage(ctx, owner, machine)
	if err != nil || !ok || work.Kind != "arch" || !strings.Contains(work.Item, "Mẫu A") ||
		!strings.Contains(work.Item, "https://blog.example.test/arch-item-0001") {
		t.Fatalf("work %+v %v %v", work, ok, err)
	}
}
