package intelbot_test

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"app.local/server/internal/botapi"
	"app.local/server/internal/botapi/wire"
	"app.local/server/internal/kb"
)

// A hot item arrives at once as plain text with a read button; pressing it
// marks the item read and edits the message; the same item handed over
// again is not sent twice.
func TestHotNewsAndReadButton(t *testing.T) {
	w := newWorld(t)
	ctx := context.Background()
	owner := w.env.User("owner")
	id := w.intel(owner, "hot-item-0001", "Lỗ hổng mới ở https://evil.example.com/x", true, w.base.Add(-time.Hour))
	chatID := w.botChat(owner)
	m := w.waitBotMessages(owner, chatID, 1)[0]
	if !strings.HasPrefix(m.GetText(), "🛡 An ninh · nóng") || !strings.Contains(m.GetText(), "Lỗ hổng mới") ||
		!strings.Contains(m.GetText(), "2 nhóm nhắc tới") || len(m.GetEntities()) != 0 {
		t.Fatalf("hot message %q, entities %v", m.GetText(), m.GetEntities())
	}
	if got := buttonData(m); !slices.Equal(got, []string{fmt.Sprintf("v1:ri:%d", id)}) {
		t.Fatalf("buttons %v", got)
	}
	if answer := w.press(owner, m, fmt.Sprintf("v1:ri:%d", id)); answer != "" {
		t.Fatalf("answer %q", answer)
	}
	it, err := w.kb.GetIntel(ctx, kb.Viewer{UserID: owner}, id)
	if err != nil || it.ReadAt == nil {
		t.Fatalf("item %+v %v", it, err)
	}
	edited := w.message(owner, chatID, m.GetSeq())
	if !strings.HasSuffix(edited.GetText(), "✓ Đã đọc") || edited.GetReplyMarkup() != nil {
		t.Fatalf("edited %q %v", edited.GetText(), edited.GetReplyMarkup())
	}
	w.intel(owner, "hot-item-0001", "Lỗ hổng mới ở https://evil.example.com/x", true, w.base.Add(-time.Hour))
	if n := len(w.botMessages(owner, chatID)); n != 1 {
		t.Fatalf("%d messages after the same item again", n)
	}
}

// Buttons naming another owner's items or sources find nothing and change
// nothing.
func TestCallbackOfAnotherOwnerIsRefused(t *testing.T) {
	w := newWorld(t)
	ctx := context.Background()
	owner, other := w.env.User("owner"), w.env.User("other")
	mine := w.intel(owner, "own-item-0001", "Tin của chủ", false, w.base.Add(-time.Hour))
	_, source := w.archReader(owner, 1)
	w.intel(other, "oth-item-0001", "Tin của người khác", false, w.base.Add(-time.Hour))
	otherChat := w.botChat(other)
	for i, data := range []string{fmt.Sprintf("v1:ri:%d", mine), fmt.Sprintf("v1:rl:%d", mine), fmt.Sprintf("v1:so:%d", source)} {
		sent, err := w.api.SendAsSystemBot(ctx, w.bot.BotID(), botapi.OutgoingMessage{ChatID: otherChat, Text: "x", RandomID: int64(100 + i),
			ReplyMarkup: &wire.ReplyMarkup{InlineKeyboard: [][]wire.InlineButton{{{Text: "x", CallbackData: &data}}}}})
		if err != nil {
			t.Fatal(err)
		}
		want := "Không tìm thấy tin"
		if strings.Contains(data, ":so:") {
			want = "Không tìm thấy nguồn"
		}
		if answer := w.press(other, sent, data); answer != want {
			t.Fatalf("%s: answer %q", data, answer)
		}
	}
	it, err := w.kb.GetIntel(ctx, kb.Viewer{UserID: owner}, mine)
	if err != nil || it.ReadAt != nil {
		t.Fatalf("the owner's item changed: %+v %v", it, err)
	}
	list, err := w.kb.ArchSources(ctx, kb.Viewer{UserID: owner})
	if err != nil || list.Sources[0].State != kb.ArchTrial {
		t.Fatalf("the owner's source changed: %+v %v", list, err)
	}
}

// Someone without news gets one line, whatever they write.
func TestOnlyNewsOwnersAreServed(t *testing.T) {
	w := newWorld(t)
	stranger := w.env.User("stranger")
	chatID := w.botChat(stranger)
	w.say(stranger, chatID, "/hom_nay")
	if got := w.waitBotMessages(stranger, chatID, 1)[0].GetText(); got != "Bot này chỉ dành cho chủ dữ liệu tình báo." {
		t.Fatalf("answer %q", got)
	}
}

// /tim finds the owner's own news only, accents optional.
func TestSearchFindsOnlyOwnNews(t *testing.T) {
	w := newWorld(t)
	owner, other := w.env.User("owner"), w.env.User("other")
	w.intel(owner, "own-item-0001", "OpenSSL có lỗi tràn bộ đệm", false, w.base.Add(-time.Hour))
	w.intel(other, "oth-item-0001", "OpenSSL của người khác", false, w.base.Add(-time.Hour))
	chatID := w.botChat(owner)
	w.say(owner, chatID, "/tim openssl")
	got := w.waitBotMessages(owner, chatID, 1)[0].GetText()
	if !strings.Contains(got, "tràn bộ đệm") || strings.Contains(got, "người khác") || !strings.Contains(got, "1–1 trên 1") {
		t.Fatalf("results %q", got)
	}
	w.say(owner, chatID, "/tim tran bo dem")
	if got := w.waitBotMessages(owner, chatID, 2)[1].GetText(); !strings.Contains(got, "tràn bộ đệm") {
		t.Fatalf("folded search %q", got)
	}
	w.say(owner, chatID, "/tim")
	if got := w.waitBotMessages(owner, chatID, 3)[2].GetText(); !strings.HasPrefix(got, "Cách dùng") {
		t.Fatalf("usage %q", got)
	}
}

// The daily digests go out once a day from the owner's hour: running again
// sends nothing, the next day sends again, and after days down only one
// catch-up goes out. "Mark all read" marks exactly the listed items.
func TestDailyDigests(t *testing.T) {
	w := newWorld(t)
	ctx := context.Background()
	owner := w.env.User("owner")
	a := w.intel(owner, "dig-item-0001", "Tin một", false, w.base.Add(-time.Hour))
	b := w.intel(owner, "dig-item-0002", "Tin hai", false, w.base.Add(-2*time.Hour))
	old := w.intel(owner, "dig-item-0003", "Tin cũ", false, w.base.Add(-30*time.Hour))
	machine, source := w.archReader(owner, 1)
	w.arch(owner, machine, source, "arch-item-0001", "Mẫu A", 80, w.base.Add(-time.Hour))
	w.arch(owner, machine, source, "arch-item-0002", "Mẫu B", 60, w.base.Add(-time.Hour))
	chatID := w.botChat(owner)

	once := func() {
		t.Helper()
		if err := w.bot.DigestsOnce(ctx); err != nil {
			t.Fatal(err)
		}
	}
	once()
	msgs := w.botMessages(owner, chatID)
	if len(msgs) != 4 {
		t.Fatalf("%d messages", len(msgs))
	}
	list := msgs[0]
	if !strings.HasPrefix(list.GetText(), "🛡 An ninh · 24 giờ qua · 2 tin") || strings.Contains(list.GetText(), "Tin cũ") {
		t.Fatalf("security digest %q", list.GetText())
	}
	if msgs[1].GetText() != "🏗 Kiến trúc hôm nay · 2 tin" || !strings.Contains(msgs[2].GetText(), "Mẫu A") {
		t.Fatalf("architecture %q / %q", msgs[1].GetText(), msgs[2].GetText())
	}
	// The reader machine is chosen, so the AI check is offered too.
	if got := buttonData(msgs[2]); len(got) != 4 || !strings.HasPrefix(got[0], "v1:ra:") ||
		got[1] != "url:https://blog.example.test/arch-item-0001" || got[2] != fmt.Sprintf("v1:so:%d", source) ||
		got[3] != "v1:ai:a:"+strings.TrimPrefix(got[0], "v1:ra:") {
		t.Fatalf("architecture buttons %v", got)
	}
	once()
	if n := len(w.botMessages(owner, chatID)); n != 4 {
		t.Fatalf("sent again: %d", n)
	}

	// Mark all read: the two listed, not the old one.
	data := buttonData(list)
	all := data[len(data)-1]
	if !strings.HasPrefix(all, "v1:rl:") {
		t.Fatalf("buttons %v", data)
	}
	if answer := w.press(owner, list, all); answer != "" {
		t.Fatalf("answer %q", answer)
	}
	for id, read := range map[int64]bool{a: true, b: true, old: false} {
		it, err := w.kb.GetIntel(ctx, kb.Viewer{UserID: owner}, id)
		if err != nil || (it.ReadAt != nil) != read {
			t.Fatalf("item %d read %v: %+v %v", id, read, it.ReadAt, err)
		}
	}
	if edited := w.message(owner, chatID, list.GetSeq()); edited.GetReplyMarkup() != nil || !strings.HasSuffix(edited.GetText(), "✓ Đã đánh dấu đã đọc tất cả") {
		t.Fatalf("edited %q %v", edited.GetText(), edited.GetReplyMarkup())
	}

	// Before the hour of the next day nothing is due; from it the day goes out.
	w.clock.set(w.base.Add(21*time.Hour + 59*time.Minute))
	once()
	if n := len(w.botMessages(owner, chatID)); n != 4 {
		t.Fatalf("before the hour: %d", n)
	}
	w.clock.set(w.base.Add(22 * time.Hour))
	once()
	if n := len(w.botMessages(owner, chatID)); n != 7 {
		t.Fatalf("next day: %d", n) // the security items are read: architecture only
	}

	// Down for days: one catch-up, not one per day missed.
	if _, err := w.env.Store.Pool().Exec(ctx, `UPDATE intel_bot_digests SET last_day = last_day - 5 WHERE user_id = $1`, owner); err != nil {
		t.Fatal(err)
	}
	late := w.base.Add(26 * time.Hour)
	w.clock.set(late)
	w.intel(owner, "dig-item-0004", "Tin mới", false, late.Add(-time.Hour))
	once()
	once()
	msgs = w.botMessages(owner, chatID)
	if len(msgs) != 8 || !strings.Contains(msgs[7].GetText(), "Tin mới") {
		t.Fatalf("catch-up: %d", len(msgs))
	}
}

// /cai_dat changes the settings in place, and they are kept.
func TestSettingsButtons(t *testing.T) {
	w := newWorld(t)
	owner := w.env.User("owner")
	w.intel(owner, "own-item-0001", "Tin", false, w.base.Add(-time.Hour))
	chatID := w.botChat(owner)
	w.say(owner, chatID, "/cai_dat")
	m := w.waitBotMessages(owner, chatID, 1)[0]
	if !strings.Contains(m.GetText(), "08:00") {
		t.Fatalf("settings %q", m.GetText())
	}
	w.press(owner, m, "v1:st:h+")
	w.press(owner, m, "v1:st:ti")
	if got := w.message(owner, chatID, m.GetSeq()).GetText(); !strings.Contains(got, "09:00") || !strings.Contains(got, "Tóm tắt an ninh: tắt") {
		t.Fatalf("edited %q", got)
	}
	w.say(owner, chatID, "/cai_dat")
	if got := w.waitBotMessages(owner, chatID, 2)[1].GetText(); !strings.Contains(got, "09:00") {
		t.Fatalf("kept %q", got)
	}
}

// A source the Advisor adds is told with its reason and a button that
// drops it.
func TestAdvisorSourceNoticeAndDrop(t *testing.T) {
	w := newWorld(t)
	ctx := context.Background()
	owner := w.env.User("owner")
	machine, _ := w.archReader(owner, 1)
	v := kb.Viewer{UserID: owner}
	if _, err := w.kb.AddArchCandidates(ctx, v, machine, []kb.ArchCandidateInput{{
		ArchSourceInput: kb.ArchSourceInput{Kind: kb.ArchKindRSS, Ref: "https://other.example.test/feed", Title: "Blog kiến trúc"},
		Score:           80, SampleReason: "mẫu tốt"}}, ""); err != nil {
		t.Fatal(err)
	}
	list, err := w.kb.ArchSources(ctx, v)
	if err != nil {
		t.Fatal(err)
	}
	var id int64
	for _, src := range list.Sources {
		if src.State == kb.ArchCandidate {
			id = src.ID
		}
	}
	p := 85
	if _, err := w.kb.DecideArchSource(ctx, v, machine, kb.ArchDecision{ID: id, Decision: kb.ArchApprove, P: &p, Reason: "bài sâu, xem https://x.example.com"}, ""); err != nil {
		t.Fatal(err)
	}
	chatID := w.botChat(owner)
	m := w.waitBotMessages(owner, chatID, 1)[0]
	if !strings.Contains(m.GetText(), "«Blog kiến trúc»") || !strings.Contains(m.GetText(), "Lý do: bài sâu") || len(m.GetEntities()) != 0 {
		t.Fatalf("notice %q %v", m.GetText(), m.GetEntities())
	}
	w.press(owner, m, fmt.Sprintf("v1:so:%d", id))
	list, err = w.kb.ArchSources(ctx, v)
	if err != nil {
		t.Fatal(err)
	}
	for _, src := range list.Sources {
		if src.ID == id && src.State != kb.ArchDropped {
			t.Fatalf("source %+v", src)
		}
	}
}

// /nguon ends with the machines reading the news; a button chooses the
// reader of each kind, the message showing the choice in place.
func TestReaderButtons(t *testing.T) {
	w := newWorld(t)
	owner := w.env.User("owner")
	machine, _ := w.archReader(owner, 1)
	w.intel(owner, "own-item-0001", "Tin", false, w.base.Add(-time.Hour))
	chatID := w.botChat(owner)
	w.say(owner, chatID, "/nguon")
	m := w.waitBotMessages(owner, chatID, 3)[2]
	if got := m.GetText(); !strings.Contains(got, "Tin an ninh: chưa chọn") || !strings.Contains(got, "Tin kiến trúc: pc") {
		t.Fatalf("readers %q", got)
	}
	if answer := w.press(owner, m, fmt.Sprintf("v1:mr:i:%d", machine)); answer != "" {
		t.Fatalf("press %q", answer)
	}
	if got := w.message(owner, chatID, m.GetSeq()).GetText(); !strings.Contains(got, "Tin an ninh: pc") {
		t.Fatalf("edited %q", got)
	}
	list, err := w.kb.IntelSources(context.Background(), kb.Viewer{UserID: owner})
	if err != nil || list.Reader == nil || list.Reader.MachineID != machine {
		t.Fatalf("reader %+v %v", list.Reader, err)
	}
}
