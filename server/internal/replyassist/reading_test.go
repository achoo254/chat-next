package replyassist

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"google.golang.org/protobuf/proto"
)

// readingChat is a group of the owner, mate and peer.
const readingChat int64 = 1010

func readingFixture(t *testing.T) *fixture {
	t.Helper()
	f := newFixture(t)
	f.chat(readingChat, "group", f.tgAccount(), f.owner, f.mate, f.peer)
	return f
}

// posts adds n messages of mate at once.
func (f *fixture) posts(n int, text string) {
	f.t.Helper()
	f.exec(`INSERT INTO messages (chat_id, seq, id, from_id, text)
		SELECT c.id, c.last_seq + g, c.id * 1000000 + c.last_seq + g, $3, $4 FROM chats c, generate_series(1, $2::int) g WHERE c.id = $1`,
		readingChat, n, f.mate, text)
	f.exec(`UPDATE chats SET last_seq = last_seq + $2 WHERE id = $1`, readingChat, n)
}

func (f *fixture) beginSpans() *appv1.BeginChatAnalysisResponse {
	f.t.Helper()
	b, err := f.svc.BeginChatAnalysis(context.Background(), f.owner, Begin{MachineID: 1, ChatID: readingChat, NameMarks: true, Spans: true})
	if err != nil {
		f.t.Fatal(err)
	}
	return b
}

// done stores a result of run b.
func (f *fixture) done(b *appv1.BeginChatAnalysisResponse) {
	f.t.Helper()
	out, err := f.svc.PutChatAnalysis(context.Background(), f.owner, PutResult{MachineID: 1, Request: &appv1.PutChatAnalysisRequest{
		RunId: b.GetRunId(), ChatId: readingChat, ThroughSeq: b.GetThroughSeq(), Model: "sonnet", ResultJson: `{}`,
	}})
	if err != nil || !out.GetStored() {
		f.t.Fatalf("stored %v: %v", out.GetStored(), err)
	}
}

// reads is a run as "from-to(messages) …, left after..before".
func reads(b *appv1.BeginChatAnalysisResponse) string {
	var parts []string
	for _, s := range b.GetSpans() {
		parts = append(parts, fmt.Sprintf("%d-%d(%d)", s.GetFromSeq(), s.GetToSeq(), s.GetMessages()))
	}
	if b.GetUnreadBeforeSeq() != 0 {
		parts = append(parts, fmt.Sprintf("left %d..%d", b.GetUnreadAfterSeq(), b.GetUnreadBeforeSeq()))
	}
	return strings.Join(parts, " ")
}

func (f *fixture) wantReads(want string) *appv1.BeginChatAnalysisResponse {
	f.t.Helper()
	b := f.beginSpans()
	if got := reads(b); got != want {
		f.t.Fatalf("the run reads %s, want %s", got, want)
	}
	return b
}

func TestRunReadsEveryNewMessage(t *testing.T) {
	for _, c := range []struct {
		n    int
		want string
	}{
		{0, "41-100(60)"},
		{1, "42-101(60)"},
		{40, "81-140(60)"},
		{41, "81-141(61)"},
		{60, "81-160(80)"},
		{150, "81-250(170)"},
		{380, "81-480(400)"},
		// Less of what was read before, but every new one.
		{400, "101-500(400)"},
		{401, "102-501(400) left 100..102"},
		{650, "351-750(400) left 100..351"},
	} {
		t.Run(fmt.Sprint(c.n), func(t *testing.T) {
			f := readingFixture(t)
			f.posts(100, "x")
			// The first run reads its window; what came before is not new.
			f.done(f.wantReads("41-100(60)"))
			f.posts(c.n, "y")
			f.wantReads(c.want)
		})
	}
}

func TestRunIsBoundedByItsText(t *testing.T) {
	f := readingFixture(t)
	f.posts(10, "x")
	f.done(f.wantReads("1-10(10)"))
	// Each counts as 1600 characters: 75 fit.
	f.posts(100, strings.Repeat("ữ", 5000))
	f.done(f.wantReads("36-110(75) left 10..36"))
	// The window alone takes 96000, and 15 more fit.
	f.done(f.wantReads("21-35(15) 51-110(60) left 10..21"))
	f.done(f.wantReads("11-20(10) 51-110(60)"))
	f.wantReads("51-110(60)")
}

func TestUnreadIsReadOnAndToldUntilThen(t *testing.T) {
	f := readingFixture(t)
	f.posts(100, "x")
	f.done(f.wantReads("41-100(60)"))
	f.exec(`UPDATE messages SET date = to_timestamp(seq) WHERE chat_id = $1`, readingChat)
	if got := f.get(readingChat); got.GetUnread() != nil {
		t.Fatalf("%v", got.GetUnread())
	}
	f.posts(1200, "y")
	f.exec(`UPDATE messages SET date = to_timestamp(seq) WHERE chat_id = $1`, readingChat)
	b := f.wantReads("901-1300(400) left 100..901")
	if got := f.get(readingChat); got.GetUnread() != nil {
		t.Fatalf("before the result is stored: %v", got.GetUnread())
	}
	f.done(b)
	told := func(count int32, first, last int64) {
		t.Helper()
		got := f.get(readingChat).GetUnread()
		if got.GetCount() != count || got.GetFirstDate() != first || got.GetLastDate() != last {
			t.Fatalf("%v, want %d from %d to %d", got, count, first, last)
		}
	}
	told(800, 101, 900)
	if f.get(readingChat).GetPending() {
		t.Fatal("what is unread asks for a run by itself")
	}
	// A run that fails leaves all as it was.
	f.wantReads("561-900(340) 1241-1300(60) left 100..561")
	told(800, 101, 900)
	f.done(f.wantReads("561-900(340) 1241-1300(60) left 100..561"))
	told(460, 101, 560)
	// Removed and hidden messages are not told of.
	f.exec(`UPDATE messages SET deleted_at = now() WHERE chat_id = $1 AND seq = 560`, readingChat)
	f.exec(`INSERT INTO user_hidden_messages (user_id, chat_id, seq) VALUES ($1, $2, 101)`, f.owner, readingChat)
	told(458, 102, 559)
	// New messages come first; what is left room for is read on.
	f.posts(100, "z")
	f.done(f.wantReads("281-560(280) 1281-1400(120) left 100..281"))
	// More new ones than fit: one span takes in both, and no unread message is out of it.
	f.posts(500, "z")
	f.exec(`UPDATE messages SET date = to_timestamp(seq) WHERE chat_id = $1`, readingChat)
	f.done(f.wantReads("1501-1900(400) left 100..1501"))
	told(maxUnreadCounted, 102, 1500)
	// Synced late, with its date of then: the oldest is not the first.
	f.exec(`UPDATE messages SET date = to_timestamp(50) WHERE chat_id = $1 AND seq = 700`, readingChat)
	told(maxUnreadCounted, 50, 1500)
	for range 10 {
		f.done(f.beginSpans())
	}
	if b := f.wantReads("1841-1900(60)"); b.GetUnreadAfterSeq() != 0 || f.get(readingChat).GetUnread() != nil {
		t.Fatal("still unread")
	}
}

// Every message after the first analysis is read by some run, whatever
// comes meanwhile.
func TestNoNewMessageIsLost(t *testing.T) {
	f := readingFixture(t)
	f.posts(30, "x")
	f.done(f.beginSpans())
	read := map[int64]bool{}
	for _, n := range []int{401, 3, 0, 900, 70, 0, 0, 0, 0, 0} {
		f.posts(n, "y")
		b := f.beginSpans()
		total := 0
		for _, s := range b.GetSpans() {
			total += int(s.GetMessages())
			for seq := s.GetFromSeq(); seq <= s.GetToSeq(); seq++ {
				read[seq] = true
			}
		}
		if total > maxRunMessages {
			t.Fatalf("%d messages", total)
		}
		for seq := int64(31); seq <= b.GetThroughSeq(); seq++ {
			if !read[seq] && (seq <= b.GetUnreadAfterSeq() || seq >= b.GetUnreadBeforeSeq()) {
				t.Fatalf("message %d was not read and is not told of: %s", seq, reads(b))
			}
		}
		f.done(b)
	}
	if got := f.get(readingChat).GetUnread(); got != nil {
		t.Fatalf("%v", got)
	}
}

// Hidden messages are in no page, so they take no room.
func TestSpansCountWhatTheOwnerSees(t *testing.T) {
	f := readingFixture(t)
	f.posts(100, "x")
	f.done(f.beginSpans())
	f.posts(100, "y")
	f.exec(`INSERT INTO user_hidden_messages (user_id, chat_id, seq) SELECT $1, $2, g FROM generate_series(111, 120) g`, f.owner, readingChat)
	f.exec(`UPDATE messages SET deleted_at = now(), text = '' WHERE chat_id = $1 AND seq = 130`, readingChat)
	f.wantReads("81-200(110)")
	f.member(readingChat, f.owner, "visible_from_seq = 150")
	f.wantReads("150-200(51)")
}

// A machine that knows no spans reads its 60 messages, and what it does not
// read is told of. A newer one reads on there.
func TestOlderMachineLeavesTheRestUnread(t *testing.T) {
	f := readingFixture(t)
	f.posts(10, "x")
	f.done(f.beginKnown(readingChat))
	f.posts(100, "y")
	b := f.beginKnown(readingChat)
	if got := reads(b); got != "left 10..51" {
		t.Fatal(got)
	}
	f.done(b)
	if got := f.get(readingChat).GetUnread().GetCount(); got != 40 {
		t.Fatalf("%d unread", got)
	}
	// It does not read on itself.
	b = f.beginKnown(readingChat)
	if got := reads(b); got != "left 10..51" {
		t.Fatal(got)
	}
	f.done(b)
	f.wantReads("11-110(100)")
}

// Every new message that waits is marked so, past 60 of them. One that this
// run reads on may have been answered: it is told apart, and neither takes
// the place of what waits nor chooses the model.
func TestWaitingMessagesOfARun(t *testing.T) {
	f := readingFixture(t)
	mine := f.post(readingChat, f.owner, "hỏi", 0)
	f.done(f.beginSpans())
	replies := func(n int) {
		f.posts(n, "y")
		f.exec(`UPDATE messages SET reply_to_seq = $2 WHERE chat_id = $1 AND seq > $2`, readingChat, mine)
	}
	replies(500)
	b := f.wantReads("102-501(400) left 1..102")
	if seqs := b.GetPendingSeqs(); len(seqs) != 400 || seqs[0] != 102 || !slices.IsSorted(seqs) || len(b.GetCaughtUpSeqs()) != 0 {
		t.Fatalf("%v, %v", seqs, b.GetCaughtUpSeqs())
	}
	f.done(b)
	f.profile(f.mate)
	f.exec(`UPDATE contact_profiles SET role = 'boss'`)
	b = f.wantReads("2-101(100) 442-501(60)")
	if b.GetWasUnreadAfterSeq() != 1 || b.GetWasUnreadBeforeSeq() != 102 {
		t.Fatalf("was unread %d..%d", b.GetWasUnreadAfterSeq(), b.GetWasUnreadBeforeSeq())
	}
	if len(b.GetPendingSeqs()) != 0 || b.GetOpus() {
		t.Fatalf("read again with nothing new, %v wait (opus %v)", b.GetPendingSeqs(), b.GetOpus())
	}
	if seqs := b.GetCaughtUpSeqs(); len(seqs) != 100 || seqs[0] != 2 || seqs[99] != 101 {
		t.Fatalf("%v", seqs)
	}
	replies(1)
	b = f.wantReads("2-101(100) 443-502(60)")
	if !slices.Equal(b.GetPendingSeqs(), []int64{502}) || len(b.GetCaughtUpSeqs()) != 100 || !b.GetOpus() {
		t.Fatalf("%v wait, %d caught up (opus %v)", b.GetPendingSeqs(), len(b.GetCaughtUpSeqs()), b.GetOpus())
	}
}

// A run the previous binary began says nothing of what it left: none of what
// came since the stored analysis counts as read, nor of what was left before.
func TestRunOfThePreviousBinaryLeavesAllUnread(t *testing.T) {
	for what, previous := range map[string]string{
		"with a context": `UPDATE reply_run_contexts SET through_seq = NULL, unread_after_seq = 0, unread_before_seq = 0`,
		"without one":    `WITH gone AS (DELETE FROM reply_run_contexts) UPDATE reply_analysis_runs SET has_context = false`,
	} {
		t.Run(what, func(t *testing.T) {
			f := readingFixture(t)
			f.posts(100, "x")
			first := f.beginKnown(readingChat)
			f.exec(previous)
			f.done(first)
			if got := f.get(readingChat).GetUnread(); got != nil {
				t.Fatalf("after the first analysis: %v", got)
			}
			f.posts(200, "y")
			b := f.beginKnown(readingChat)
			f.exec(previous)
			f.done(b)
			if got := f.get(readingChat).GetUnread().GetCount(); got != 200 {
				t.Fatalf("%d unread", got)
			}
			// With nothing new, what was left stays.
			b = f.beginKnown(readingChat)
			f.exec(previous)
			f.done(b)
			f.done(f.wantReads("101-300(200)"))
			if got := f.get(readingChat).GetUnread(); got != nil {
				t.Fatalf("%v", got)
			}
		})
	}
}

// A result counts nothing as read past what its run was given.
func TestResultPastItsRunIsRefused(t *testing.T) {
	f := readingFixture(t)
	f.posts(10, "x")
	b := f.beginSpans()
	f.posts(10, "y")
	b.ThroughSeq = 20
	_, err := f.svc.PutChatAnalysis(context.Background(), f.owner, PutResult{MachineID: 1, Request: &appv1.PutChatAnalysisRequest{
		RunId: b.GetRunId(), ChatId: readingChat, ThroughSeq: 20, Model: "sonnet", ResultJson: `{}`,
	}})
	if !refusedForGood(err) || f.get(readingChat).GetAnalysis() != nil {
		t.Fatalf("%v", err)
	}
}

// Whoever wrote or is clearly named in any message of a run, the first and
// last of each of the machine's pages and of each span among them, may be
// named in it, by a mark of the run. Whoever is hidden from AI may not, and
// neither may one only a message outside the run names.
func TestPeopleOfEveryMessageARunReads(t *testing.T) {
	for _, c := range []struct {
		what string
		// seq has the message; read says whether the run reads it.
		seq  int64
		read bool
	}{
		{"the newest", 750, true},
		{"the oldest of the newest 60", 691, true},
		{"just past the newest 60", 690, true},
		{"the last of the first page", 551, true},
		{"the first of the second page", 550, true},
		{"the last of the second page", 351, true},
		{"just past the run", 350, false},
		{"long past the run", 101, false},
	} {
		t.Run(c.what, func(t *testing.T) {
			f, sender, named, hidden := peopleFixture(t)
			f.posts(650, "y")
			f.place(c.seq, sender, named, hidden)
			b := f.wantReads("351-750(400) left 100..351")
			f.wantPeople(b, c.read, sender, named, hidden)
			// Read on, later: then they may be, and the others no more.
			f.done(b)
			b = f.wantReads("101-350(250) 691-750(60)")
			f.wantPeople(b, c.seq >= 691 || c.seq <= 350, sender, named, hidden)
		})
	}
}

// peopleFixture has 100 messages read, and three people outside every chat
// of the messages to come: two who may be named to AI (one to write, who is
// in the chat, and one to be named) and one hidden from it.
func peopleFixture(t *testing.T) (f *fixture, sender, named, hidden int64) {
	t.Helper()
	f = readingFixture(t)
	f.svc.nameMarks = true
	sender, named, hidden = f.user("Người Viết"), f.user("Thuỳ Dương"), f.user("Hải Yến")
	f.exec(`INSERT INTO chat_members (chat_id, user_id) VALUES ($1, $2)`, readingChat, sender)
	for i, id := range []int64{named, hidden} {
		f.exec(`INSERT INTO contact_profiles (owner_id, user_id, app, role, display_name) SELECT $1, id, 'telegram', 'colleague', name FROM users WHERE id = $2`, f.owner, id)
		f.exec(`INSERT INTO chat_members (chat_id, user_id) VALUES ($1, $2)`, groupChat, id)
		f.post(groupChat, id, "chào", 0)
		dm := int64(1020 + i)
		f.chat(dm, "private", f.tgAccount(), f.owner, id)
		f.exec(`INSERT INTO private_chats (tenant_id, user_low, user_high, chat_id) VALUES ($1, least($2::bigint, $3::bigint), greatest($2::bigint, $3::bigint), $4)`,
			tenant, f.owner, id, dm)
		if id == hidden {
			f.member(dm, f.owner, "hidden_from_ai = true")
		}
	}
	f.posts(100, "x")
	f.done(f.beginSpans())
	return f, sender, named, hidden
}

func (f *fixture) place(seq, sender, named, hidden int64) {
	f.t.Helper()
	f.exec(`UPDATE messages SET from_id = $3, text = 'nhờ Thuỳ Dương và Hải Yến xem' WHERE chat_id = $1 AND seq = $2`, readingChat, seq, sender)
}

func (f *fixture) wantPeople(b *appv1.BeginChatAnalysisResponse, read bool, sender, named, hidden int64) {
	f.t.Helper()
	if !b.GetNameMarks() || b.GetNameMarksKey() == "" {
		f.t.Fatal("a run without marks")
	}
	ids := personIDs(b)
	if slices.Contains(ids, sender) != read || slices.Contains(ids, named) != read {
		f.t.Fatalf("%v, want %d and %d among them: %v", b.GetPeople(), sender, named, read)
	}
	if slices.Contains(ids, hidden) || strings.Contains(fmt.Sprint(b.GetPeople()), "Hải Yến") {
		f.t.Fatalf("someone hidden from AI is one of %v", b.GetPeople())
	}
	// The result may mark exactly those: the mark of anyone else is no one's.
	ctx := context.Background()
	tx := f.tx()
	given, err := loadHanded(ctx, tx, b.GetRunId())
	if err != nil {
		f.t.Fatal(err)
	}
	if err := tx.Rollback(ctx); err != nil {
		f.t.Fatal(err)
	}
	stored := given.run(f.owner).Store(keyed(b, sender) + keyed(b, named) + keyed(b, hidden))
	if strings.Contains(stored, mark(sender)) != read || strings.Contains(stored, mark(named)) != read || strings.Contains(stored, mark(hidden)) {
		f.t.Fatalf("stored as %q", stored)
	}
}

// The largest run still begins fast with the most contacts to look for.
func TestLargestRunBeginsFast(t *testing.T) {
	f := readingFixture(t)
	f.exec(`INSERT INTO users (id, tenant_id, idp_sub, username, name) SELECT 1000000 + g, $1, 'many_' || g, 'many_' || g, 'Người Số ' || g FROM generate_series(1, 2500) g`, tenant)
	f.exec(`INSERT INTO chat_members (chat_id, user_id) SELECT $1, 1000000 + g FROM generate_series(501, 2400) g`, readingChat)
	f.exec(`INSERT INTO contact_profiles (owner_id, user_id, app, role, display_name)
		SELECT $1, 1000000 + g, 'telegram', 'colleague', 'Khách Hàng ' || chr(64 + (g - 1) / 26 + 1) || chr(65 + (g - 1) % 26) FROM generate_series(1, 500) g`, f.owner)
	f.posts(10, "x")
	f.done(f.beginSpans())
	f.posts(3000, "hỏi Khách Hàng AB, "+strings.Repeat("việc của Khách Hàng CD ", 6))
	f.exec(`ANALYZE`)
	began := time.Now()
	b := f.beginSpans()
	took := time.Since(began)
	t.Logf("began in %v", took)
	if n := b.GetSpans()[0].GetMessages(); took > 2*time.Second || n != maxRunMessages {
		t.Fatalf("%d messages in %v", n, took)
	}
}

func TestOwnerWroteSinceTheAnalysis(t *testing.T) {
	f := readingFixture(t)
	want := func(what string, want bool) {
		t.Helper()
		if got := f.get(readingChat).GetOwnerWroteSince(); got != want {
			t.Fatalf("%s: %v", what, got)
		}
	}
	f.post(readingChat, f.owner, "hỏi", 0)
	want("no analysis", false)
	f.done(f.beginSpans())
	want("read", false)
	f.post(readingChat, f.mate, "đây", 0)
	want("someone else wrote", false)
	seq := f.post(readingChat, f.owner, "ok", 0)
	want("the owner wrote", true)
	f.exec(`UPDATE messages SET deleted_at = now() WHERE chat_id = $1 AND seq = $2`, readingChat, seq)
	want("and removed it", false)
	content := func(m *appv1.Message) {
		t.Helper()
		raw, err := proto.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		f.exec(`UPDATE messages SET content = $3 WHERE chat_id = $1 AND seq = $2`, readingChat, f.post(readingChat, f.owner, "", 0), raw)
	}
	content(&appv1.Message{Action: &appv1.MessageAction{Kind: &appv1.MessageAction_MemberLeft{MemberLeft: &appv1.ActionMemberLeft{}}}})
	want("a service message", false)
	content(&appv1.Message{Media: &appv1.MediaRef{}})
	want("a file without a text", true)
	f.done(f.beginSpans())
	want("the file read", false)
	b := f.beginSpans()
	f.post(readingChat, f.owner, "thêm", 0)
	f.done(b)
	want("the owner wrote while the run went on", true)
	f.done(f.beginSpans())
	want("read again", false)
}
