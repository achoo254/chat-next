package metrics

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf16"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/chat"
	"app.local/server/internal/metrics/reader"
	"app.local/server/internal/store"
)

// Every number below is made up.
const (
	reportChat int64 = 5001
	novReport        = "📊 KPI THÁNG 11/2026\n• Doanh thu: 3.718,4 tr (+41%)\n• Khách mới → ròng +17"
	// The template's title with none of its lines: unmatched (a report
	// missing only some lines is read).
	octNoNumbers = "📊 KPI THÁNG 10/2026\nSố liệu đang chốt"
	octReport    = "📊 KPI THÁNG 10/2026\n• Doanh thu: 2.100 tr (-3%)\n• Khách mới → ròng -5"
	personCopy   = "📊 KPI THÁNG 10/2026\n• Doanh thu: 999 tr\n• Khách mới → ròng +1"
	chitChat     = "Chúc cả nhóm cuối tuần vui vẻ"
)

// fakeOutbox hands out the rows queued since the last read.
type fakeOutbox struct{ rows []chat.OutboxRow }

func (o *fakeOutbox) ReadOutbox(_ context.Context, afterID int64, limit int) ([]chat.OutboxRow, error) {
	var out []chat.OutboxRow
	for _, r := range o.rows {
		if r.ID > afterID && len(out) < limit {
			out = append(out, r)
		}
	}
	return out, nil
}

func (o *fakeOutbox) add(kind string, chatID int64) {
	o.rows = append(o.rows, chat.OutboxRow{ID: int64(len(o.rows) + 1), Kind: kind, ChatID: chatID})
}

type sourceFixture struct {
	*fixture
	bot, person, puppet int64
	outbox              *fakeOutbox
	sync                *syncer
	base                time.Time
}

func newSourceFixture(t *testing.T) *sourceFixture {
	f := &sourceFixture{fixture: newFixture(t), outbox: &fakeOutbox{}, base: time.Now().Add(-6 * time.Hour).Truncate(time.Second)}
	user := func(sub string) int64 {
		u, err := f.st.UpsertIdPUser(f.ctx, tenant, store.IdPProfile{Sub: "acc_" + sub, PreferredUsername: sub, Name: sub})
		if err != nil {
			t.Fatal(err)
		}
		return u.ID
	}
	f.bot, f.person, f.puppet = user("report_bot"), user("person"), user("puppet_bot")
	f.exec(`UPDATE users SET is_bot = true WHERE id = $1`, f.bot)
	// A bot of the other app, synced into Chat by the bridge.
	var account int64
	if err := f.st.Pool().QueryRow(f.ctx, `
		INSERT INTO external_accounts (owner_id, source, external_ref, secret) VALUES ($1, 'telegram', 'tg-a', '\x00') RETURNING id`, f.a).Scan(&account); err != nil {
		t.Fatal(err)
	}
	f.exec(`INSERT INTO external_users (account_id, external_user_id, user_id, is_bot) VALUES ($1, 'b', $2, true)`, account, f.puppet)
	f.exec(`INSERT INTO chats (id, tenant_id, type, creator_id) VALUES ($1, $2, 'group', $3)`, reportChat, tenant, f.a)
	for _, m := range []int64{f.a, f.b, f.bot, f.person, f.puppet} {
		f.exec(`INSERT INTO chat_members (chat_id, user_id) VALUES ($1, $2)`, reportChat, m)
	}
	f.sync = &syncer{s: f.svc, outbox: f.outbox, logger: slog.New(slog.NewTextHandler(io.Discard, nil)), pending: map[int64]bool{}}
	return f
}

func (f *sourceFixture) exec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.st.Pool().Exec(f.ctx, sql, args...); err != nil {
		f.t.Fatal(err)
	}
}

func (f *sourceFixture) post(seq, from int64, at time.Time, text string) {
	f.t.Helper()
	f.exec(`INSERT INTO messages (chat_id, seq, id, from_id, date, text) VALUES ($1, $2, $3, $4, $5, $6)`,
		reportChat, seq, reportChat*1000+seq, from, at, text)
	f.exec(`UPDATE chats SET last_seq = greatest(last_seq, $2) WHERE id = $1`, reportChat, seq)
}

func (f *sourceFixture) pass() {
	f.t.Helper()
	if err := f.sync.pass(f.ctx, false); err != nil {
		f.t.Fatal(err)
	}
}

func mark(t *testing.T, key, text, needle string) reader.Mark {
	t.Helper()
	at := strings.Index(text, needle)
	if at < 0 {
		t.Fatalf("%q not in the text", needle)
	}
	start := len(utf16.Encode([]rune(text[:at])))
	return reader.Mark{Key: key, Start: start, End: start + len(utf16.Encode([]rune(needle)))}
}

// value returns the stored value of metric for the month starting on day.
func (f *sourceFixture) value(metric int64, day string) string {
	f.t.Helper()
	var v string
	err := f.st.Pool().QueryRow(f.ctx, `
		SELECT value::text FROM metrics.points WHERE metric_id = $1 AND period_start = ($2::date)::timestamp AT TIME ZONE 'Asia/Saigon'`,
		metric, day).Scan(&v)
	if err != nil {
		return "none: " + err.Error()
	}
	return strings.TrimRight(strings.TrimRight(v, "0"), ".")
}

func (f *sourceFixture) itemStatus(seq int64) string {
	f.t.Helper()
	var status string
	if err := f.st.Pool().QueryRow(f.ctx, `SELECT status FROM metrics.raw_items WHERE chat_id = $1 AND seq = $2`, reportChat, seq).Scan(&status); err != nil {
		return "none"
	}
	return status
}

func TestChatSource(t *testing.T) {
	f := newSourceFixture(t)
	f.post(1, f.bot, f.base, novReport)
	f.post(2, f.person, f.base.Add(time.Minute), personCopy)
	f.post(3, f.bot, f.base.Add(2*time.Minute), octNoNumbers)
	f.post(4, f.bot, f.base.Add(3*time.Minute), novReport) // the same content 3 minutes later
	f.post(5, f.bot, f.base.Add(30*time.Minute), chitChat)
	f.post(6, f.puppet, f.base.Add(40*time.Minute), octReport)

	board, err := f.svc.CreateBoard(f.ctx, f.a, "Sales", "")
	if err != nil {
		t.Fatal(err)
	}
	src, err := f.svc.CreateChatSource(f.ctx, f.a, NewChatSource{BoardID: board.ID, Name: "Report bot", ChatID: reportChat}, "src-1")
	if err != nil {
		t.Fatal(err)
	}
	if src.Filter.Mode != FilterBots || src.BackfillDays != DefaultBackfillDays || src.ChatID != reportChat {
		t.Fatalf("source %+v", src)
	}
	tpl, err := f.svc.CreateTemplate(f.ctx, f.a, src.ID, 1, []reader.Mark{
		mark(t, "revenue", novReport, "3.718,4"), mark(t, "net_new", novReport, "+17"),
	}, "")
	if err != nil {
		t.Fatal(err)
	}
	// Bind the fields (the metric catalogue comes later); revenue in tỷ.
	var revenue, net int64
	if err := f.st.Pool().QueryRow(f.ctx, `INSERT INTO metrics.metrics (board_id, name, unit, period) VALUES ($1, 'Revenue', 'tỷ', 'month') RETURNING id`, board.ID).Scan(&revenue); err != nil {
		t.Fatal(err)
	}
	if err := f.st.Pool().QueryRow(f.ctx, `INSERT INTO metrics.metrics (board_id, name, unit, period) VALUES ($1, 'Net new', '', 'month') RETURNING id`, board.ID).Scan(&net); err != nil {
		t.Fatal(err)
	}
	f.exec(`INSERT INTO metrics.metric_bindings (metric_id, source_id, template_id, field_key) VALUES ($1, $3, $4, 'revenue'), ($2, $3, $4, 'net_new')`,
		revenue, net, src.ID, tpl.ID)

	f.pass()
	for seq, want := range map[int64]string{1: "read", 2: "none", 3: "unmatched", 4: "duplicate", 5: "ignored", 6: "read"} {
		if got := f.itemStatus(seq); got != want {
			t.Errorf("message %d: %s, want %s", seq, got, want)
		}
	}
	if got := f.value(revenue, "2026-11-01"); got != "3.7184" {
		t.Errorf("revenue Nov = %s", got)
	}
	if got := f.value(net, "2026-11-01"); got != "17" {
		t.Errorf("net Nov = %s", got)
	}
	// October comes from the bot's report, never from the person's copy.
	if got := f.value(revenue, "2026-10-01"); got != "2.1" {
		t.Errorf("revenue Oct = %s", got)
	}
	if got := f.value(net, "2026-10-01"); got != "-5" {
		t.Errorf("net Oct = %s", got)
	}
	if n := f.count(`SELECT count(*) FROM metrics.points`); n != 4 {
		t.Fatalf("%d values", n)
	}
	items, _, err := f.svc.ListRawItems(f.ctx, f.a, src.ID, "unmatched", 0, 0)
	if err != nil || len(items) != 1 || !slices.Equal(items[0].Missing, []string{"doanh thu", "khách mới ròng"}) || items[0].Error != errMissingAnchors {
		t.Fatalf("unmatched items: %+v %v", items, err)
	}
	// Raw items keep references and digests only: no message text anywhere.
	if n := f.count(`SELECT count(*) FROM metrics.raw_items WHERE external_ref LIKE '%Doanh%' OR error LIKE '%Doanh%'`); n != 0 {
		t.Fatal("message text in raw items")
	}

	// An edit overwrites the message's values and records who changed them.
	f.exec(`UPDATE messages SET text = $3, edit_version = 1, edit_date = now() WHERE chat_id = $1 AND seq = $2`,
		reportChat, 1, strings.Replace(novReport, "3.718,4", "3.000", 1))
	f.outbox.add("message_edit", reportChat)
	f.pass()
	if got := f.value(revenue, "2026-11-01"); got != "3" {
		t.Errorf("revenue Nov after the edit = %s", got)
	}
	var editor int64
	var old, now string
	if err := f.st.Pool().QueryRow(f.ctx, `SELECT edited_by_source, old_value::text, new_value::text FROM metrics.point_edits`).Scan(&editor, &old, &now); err != nil {
		t.Fatal(err)
	}
	if editor != src.ID || old != "3.7184" || now != "3" {
		t.Fatalf("edit record %d %s %s", editor, old, now)
	}
	if n := f.count(`SELECT count(*) FROM metrics.point_edits`); n != 1 {
		t.Fatalf("%d edit records (the unchanged value must not get one)", n)
	}

	// A deleted message keeps its values, flagged.
	f.exec(`UPDATE messages SET deleted_at = now(), text = '' WHERE chat_id = $1 AND seq = $2`, reportChat, 6)
	f.outbox.add("message_delete", reportChat)
	f.pass()
	if got := f.value(revenue, "2026-10-01"); got != "2.1" {
		t.Errorf("revenue Oct after the delete = %s", got)
	}
	items, _, err = f.svc.ListRawItems(f.ctx, f.a, src.ID, "read", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, it := range items {
		if it.Seq == 6 && (!it.OriginDeleted || it.Points != 2) {
			t.Fatalf("deleted message item %+v", it)
		}
	}

	// A new message wakes the source through the outbox.
	f.post(7, f.bot, time.Now(), strings.ReplaceAll(novReport, "11/2026", "12/2026"))
	f.outbox.add("message_new", reportChat)
	f.pass()
	if got := f.value(net, "2026-12-01"); got != "17" {
		t.Errorf("net Dec = %s", got)
	}

	// Only the owner sees how the messages were read.
	keys := map[int64][]int64{reportChat: {1, 2, 3, 4, 5, 7}}
	reads, err := f.svc.MetricReads(f.ctx, f.a, keys)
	if err != nil {
		t.Fatal(err)
	}
	if r := reads[chat.MessageKey{ChatID: reportChat, Seq: 1}]; r.GetStatus() != appv1.MetricReadStatus_METRIC_READ_STATUS_READ || r.GetPoints() != 2 {
		t.Errorf("chip of message 1: %v", r)
	}
	if r := reads[chat.MessageKey{ChatID: reportChat, Seq: 3}]; r.GetStatus() != appv1.MetricReadStatus_METRIC_READ_STATUS_UNMATCHED {
		t.Errorf("chip of message 3: %v", r)
	}
	for _, seq := range []int64{2, 4, 5} {
		if r, ok := reads[chat.MessageKey{ChatID: reportChat, Seq: seq}]; ok {
			t.Errorf("chip of message %d: %v", seq, r)
		}
	}
	other, err := f.svc.MetricReads(f.ctx, f.b, keys)
	if err != nil || len(other) != 0 {
		t.Fatalf("another member sees chips: %v %v", other, err)
	}
	if _, _, err := f.svc.ListRawItems(f.ctx, f.b, src.ID, "", 0, 0); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another member lists the items: %v", err)
	}
	if _, err := f.svc.Preview(f.ctx, f.b, src.ID, 1, tpl.ID, nil); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another member previews: %v", err)
	}
	if _, err := f.svc.ListTemplates(f.ctx, f.b, src.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another member lists the templates: %v", err)
	}

	// The owner leaves the chat: the source shows an error, the values stay.
	f.exec(`UPDATE chat_members SET left_at = now() WHERE chat_id = $1 AND user_id = $2`, reportChat, f.a)
	f.outbox.add("message_new", reportChat)
	f.pass()
	list, err := f.svc.ListSources(f.ctx, f.a, board.ID)
	if err != nil || len(list) != 1 || list[0].Status != "error" || list[0].Error != "chat_unavailable" {
		t.Fatalf("source after leaving: %+v %v", list, err)
	}
	if n := f.count(`SELECT count(*) FROM metrics.points`); n != 6 {
		t.Fatalf("%d values after leaving", n)
	}
}

func TestChatSourceRules(t *testing.T) {
	f := newSourceFixture(t)
	f.post(1, f.bot, f.base, novReport)
	f.post(2, f.person, f.base.Add(time.Minute), personCopy)
	board, err := f.svc.CreateBoard(f.ctx, f.a, "Sales", "")
	if err != nil {
		t.Fatal(err)
	}
	// B is not in a chat they never joined; nobody learns it exists.
	f.exec(`INSERT INTO chats (id, tenant_id, type, creator_id) VALUES (6001, $1, 'group', $2)`, tenant, f.b)
	f.exec(`INSERT INTO chat_members (chat_id, user_id) VALUES (6001, $1)`, f.b)
	if _, err := f.svc.CreateChatSource(f.ctx, f.a, NewChatSource{BoardID: board.ID, Name: "x", ChatID: 6001}, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a chat the owner is not in: %v", err)
	}
	for name, in := range map[string]NewChatSource{
		"too much history": {BoardID: board.ID, Name: "x", ChatID: reportChat, BackfillDays: MaxBackfillDays + 1},
		"no senders":       {BoardID: board.ID, Name: "x", ChatID: reportChat, Filter: ChatFilter{Mode: FilterSenders}},
		"empty keyword":    {BoardID: board.ID, Name: "x", ChatID: reportChat, Filter: ChatFilter{Mode: FilterKeyword, Keyword: "  "}},
		"unknown mode":     {BoardID: board.ID, Name: "x", ChatID: reportChat, Filter: ChatFilter{Mode: "all"}},
	} {
		if _, err := f.svc.CreateChatSource(f.ctx, f.a, in, ""); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := f.svc.CreateChatSource(f.ctx, f.b, NewChatSource{BoardID: board.ID, Name: "x", ChatID: reportChat}, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("B adds a source to A's board: %v", err)
	}

	src, err := f.svc.CreateChatSource(f.ctx, f.a, NewChatSource{BoardID: board.ID, Name: "Bots", ChatID: reportChat}, "")
	if err != nil {
		t.Fatal(err)
	}
	// A person's message is not a sample under the bots filter.
	if _, err := f.svc.CreateTemplate(f.ctx, f.a, src.ID, 2, []reader.Mark{mark(t, "revenue", personCopy, "999")}, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("template from a person's message: %v", err)
	}
	if _, err := f.svc.CreateTemplate(f.ctx, f.a, src.ID, 1, []reader.Mark{{Key: "revenue", Start: 0, End: 2}}, ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a mark on no number: %v", err)
	}
	marks := []reader.Mark{mark(t, "revenue", novReport, "3.718,4")}
	res, err := f.svc.Preview(f.ctx, f.a, src.ID, 1, 0, marks)
	if err != nil || res.Status != reader.StatusRead || len(res.Values) != 1 || res.Values[0].Value != "3718.4" || res.Values[0].Unit != "tr" {
		t.Fatalf("preview: %+v %v", res, err)
	}
	if _, err := f.svc.Preview(f.ctx, f.a, src.ID, 1, 0, nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("preview with nothing: %v", err)
	}

	// The senders filter reads the person, and only them.
	people, err := f.svc.CreateChatSource(f.ctx, f.a, NewChatSource{BoardID: board.ID, Name: "Person", ChatID: reportChat,
		Filter: ChatFilter{Mode: FilterSenders, SenderIDs: []int64{f.person}}}, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.CreateTemplate(f.ctx, f.a, people.ID, 1, marks, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a bot's message under a senders filter: %v", err)
	}
	if _, err := f.svc.CreateTemplate(f.ctx, f.a, people.ID, 2, []reader.Mark{mark(t, "revenue", personCopy, "999")}, ""); err != nil {
		t.Fatalf("the listed sender's message: %v", err)
	}

	// Backfill goes in steps of the batch size.
	for seq := int64(3); seq < 3+syncBatch+5; seq++ {
		f.post(seq, f.bot, f.base.Add(time.Duration(seq)*time.Second), chitChat+strings.Repeat("!", int(seq)))
	}
	more, err := f.svc.syncSource(f.ctx, src.ID, false)
	if err != nil || !more {
		t.Fatalf("first step: more=%v %v", more, err)
	}
	more, err = f.svc.syncSource(f.ctx, src.ID, false)
	if err != nil || more {
		t.Fatalf("second step: more=%v %v", more, err)
	}
	if n := f.count(`SELECT count(*) FROM metrics.raw_items WHERE source_id = $1`, src.ID); n != syncBatch+6 {
		t.Fatalf("%d items after the backfill", n)
	}

	// Outside the backfill window nothing is read.
	f.post(1000, f.bot, time.Now().Add(-100*24*time.Hour), novReport)
	if _, err := f.svc.syncSource(f.ctx, src.ID, false); err != nil {
		t.Fatal(err)
	}
	if got := f.itemStatus(1000); got != "none" {
		t.Fatalf("a message older than the window: %s", got)
	}
}

func TestReadBestAndUnits(t *testing.T) {
	if got := canonicalUnit(" Triệu "); got != "tr" {
		t.Fatalf("canonical unit %q", got)
	}
	if got := canonicalUnit("đơn"); got != "đơn" {
		t.Fatalf("count unit %q", got)
	}
	at := time.Date(2026, 11, 25, 20, 0, 0, 0, time.UTC) // 26/11 03:00 in Saigon
	if got := periodStart(reader.Value{}, "week", at); !got.Equal(time.Date(2026, 11, 23, 0, 0, 0, 0, saigon)) {
		t.Fatalf("week start %v", got)
	}
	if got := periodStart(reader.Value{}, "point", at); !got.Equal(at) {
		t.Fatalf("point %v", got)
	}
	p := reader.Period{Kind: "day", Year: 2026, Month: 11, Day: 23}
	if got := periodStart(reader.Value{Period: &p}, "month", at); !got.Equal(time.Date(2026, 11, 1, 0, 0, 0, 0, saigon)) {
		t.Fatalf("month from heading %v", got)
	}
	f := ChatFilter{Mode: FilterKeyword, Keyword: "KPI"}
	if !f.passes(1, false, "kpi tuần") || f.passes(1, true, "doanh thu") {
		t.Fatal("keyword filter")
	}
	if (ChatFilter{Mode: FilterBots}).passes(1, false, novReport) {
		t.Fatal("a person passes the bots filter")
	}
}

// A template taught later for a new line does not take the values of the
// metrics still bound to the older template: each metric reads with its
// own template, whichever template reads the message best.
func TestEveryTemplateGivesItsBoundValues(t *testing.T) {
	const (
		oldFormat = "📊 KPI THÁNG 10/2026\n• Doanh thu: 2153 tr\n• VPS: 4 tr"
		newFormat = "📊 KPI THÁNG 11/2026\n• Doanh thu: 3007 tr\n• Storage: 16 tr"
	)
	f := newSourceFixture(t)
	f.post(1, f.bot, f.base, oldFormat)
	f.post(2, f.bot, f.base.Add(time.Hour), newFormat)
	board, err := f.svc.CreateBoard(f.ctx, f.a, "Sales", "")
	if err != nil {
		t.Fatal(err)
	}
	src, err := f.svc.CreateChatSource(f.ctx, f.a, NewChatSource{BoardID: board.ID, Name: "Bot", ChatID: reportChat}, "")
	if err != nil {
		t.Fatal(err)
	}
	older, err := f.svc.CreateTemplate(f.ctx, f.a, src.ID, 1, []reader.Mark{mark(t, "revenue", oldFormat, "2153 tr"), mark(t, "vps", oldFormat, "4 tr")}, "")
	if err != nil {
		t.Fatal(err)
	}
	newer, err := f.svc.CreateTemplate(f.ctx, f.a, src.ID, 2, []reader.Mark{mark(t, "revenue", newFormat, "3007 tr"), mark(t, "storage", newFormat, "16 tr")}, "")
	if err != nil {
		t.Fatal(err)
	}
	bind := func(name string, tpl int64, field string) int64 {
		m, err := f.svc.CreateMetric(f.ctx, f.a, board.ID, MetricInput{Name: name, Unit: "tr", Period: "month"}, "")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.svc.SetBinding(f.ctx, f.a, m.ID, Binding{SourceID: src.ID, TemplateID: tpl, FieldKey: field}); err != nil {
			t.Fatal(err)
		}
		return m.ID
	}
	revenue := bind("Revenue", newer.ID, "revenue")
	storage := bind("Storage", newer.ID, "storage")
	vps := bind("VPS", older.ID, "vps")
	f.pass()
	// October: the older template reads more, yet revenue still comes from the newer one.
	for _, c := range []struct {
		metric int64
		month  string
		want   string
	}{
		{revenue, "2026-10-01", "2153"},
		{vps, "2026-10-01", "4"},
		{revenue, "2026-11-01", "3007"},
		{storage, "2026-11-01", "16"},
	} {
		if got := f.value(c.metric, c.month); got != c.want {
			t.Errorf("metric %d %s = %s, want %s", c.metric, c.month, got, c.want)
		}
	}
	if n := f.count(`SELECT count(*) FROM metrics.points`); n != 4 {
		t.Fatalf("%d values, want 4", n)
	}
}
