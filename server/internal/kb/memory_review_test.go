package kb

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
)

// reviewMemory is the memory a check reads: a fact said twice, two facts
// that contradict each other, two lines only alike in words, and a fact
// true then and another true now.
const (
	machinesText = "- 2026-01-05: Dùng MacBook Pro M1 làm máy chính.\n" +
		"- 2026-03-10: Dùng MacBook Pro M1 làm máy chính.\n" +
		"- 2026-06-02: Máy chính là Mac mini M4."
	habitsText = "- 2026-02-01: Thích cà phê đen không đường.\n" +
		"- 2026-02-01: Thích trà đen không đường.\n" +
		"- 2026-04-01: Commit theo conventional commits.\n" +
		"- 2026-05-01: Không bao giờ dùng conventional commits."
	addressText = "- 2025-08-01: Sống ở Đà Nẵng.\n- 2026-09-01: Chuyển ra Hà Nội sống."
)

func (f *fixture) reviewTopics(t *testing.T) (machines, habits, address Document) {
	t.Helper()
	machines, habits, address = f.topic(f.owner, "Máy tính", machinesText), f.topic(f.owner, "Thói quen", habitsText), f.topic(f.owner, "Nơi ở", addressText)
	// The fixture's clock stands still: made one minute apart, in this order.
	for i, d := range []Document{machines, habits, address} {
		f.exec(`UPDATE kb.documents SET created_at = created_at - make_interval(mins => $2) WHERE id = $1`, d.ID, 3-i)
	}
	return machines, habits, address
}

func (f *fixture) memoryState() map[string]string {
	f.t.Helper()
	rows, err := f.st.Pool().Query(context.Background(), `SELECT d.id::text || ':' || (d.deleted_at IS NOT NULL)::text || ':' ||
			coalesce((SELECT max(v.version) FROM kb.versions v WHERE v.document_id = d.id), 0)::text,
			coalesce((SELECT v.markdown FROM kb.versions v WHERE v.document_id = d.id ORDER BY v.version DESC LIMIT 1), '')
		FROM kb.documents d WHERE d.owner_id = $1`, f.owner)
	if err != nil {
		f.t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			f.t.Fatal(err)
		}
		out[k] = v
	}
	return out
}

func sameState(t *testing.T, before, after map[string]string, what string) {
	t.Helper()
	if len(before) != len(after) {
		t.Fatalf("%s: %d documents, then %d", what, len(before), len(after))
	}
	for k, v := range before {
		if after[k] != v {
			t.Fatalf("%s: %s changed:\n%q\n%q", what, k, v, after[k])
		}
	}
}

func ref(d Document, line int, text string) LineRef {
	return LineRef{TopicID: d.ID, Version: d.Version, Line: line, Text: text}
}

func line(markdown string, n int) string { return strings.Split(markdown, "\n")[n-1] }

func TestReviewMemoryReadsPagesWithLines(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	machines, habits, address := f.reviewTopics(t)
	tied := f.topic(f.owner, "Nhóm A", "- 2026-07-01: Họp thứ Hai.", "chat:42")
	f.exec(`INSERT INTO kb.chat_ai_snapshots (tenant_id, user_id, chat_id, hidden_from_ai) VALUES ($1, $2, 42, false)`, tenant, f.owner)
	f.topic(f.other, "Của người khác", "- 2026-07-01: Không đọc được.")
	hidden := f.topic(f.owner, "Ẩn", "- 2026-07-01: Ẩn với AI.")
	f.exec(`UPDATE kb.documents SET hidden_from_ai = true WHERE id = $1`, hidden.ID)
	before := f.memoryState()

	page, err := f.svc.ReviewMemoryForAI(ctx, me, AIPathMCP, 0, false, 0, 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Topics) != 2 || page.Topics[0].ID != machines.ID || page.Topics[1].ID != habits.ID || page.NextOffset != 2 {
		t.Fatalf("first page %+v", page)
	}
	first := page.Topics[0]
	if first.Version != 1 || len(first.Lines) != 3 || first.Lines[1] != (MemoryLine{Line: 2, Date: "2026-03-10", Text: line(machinesText, 2)}) {
		t.Fatalf("lines %+v", first)
	}
	page, err = f.svc.ReviewMemoryForAI(ctx, me, AIPathMCP, 0, false, page.NextOffset, 2)
	if err != nil || len(page.Topics) != 1 || page.Topics[0].ID != address.ID || page.NextOffset != 0 {
		t.Fatalf("last page %+v %v", page, err)
	}
	// A chat's topics come with that chat only; hidden and others' never.
	page, err = f.svc.ReviewMemoryForAI(ctx, me, AIPathMCP, 42, false, 0, ReviewPageMax)
	if err != nil || len(page.Topics) != 4 || page.Topics[3].ID != tied.ID || page.Topics[3].ChatID != 42 {
		t.Fatalf("with chat 42: %+v %v", page, err)
	}
	if _, err := f.svc.ReviewMemoryForAI(ctx, me, AIPathMCP, 0, false, 0, ReviewPageMax+1); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a page too large: %v", err)
	}
	on := true
	if _, err := f.svc.SetMemorySettings(ctx, me, MemorySettingsChange{Paused: &on}, ""); err != nil {
		t.Fatal(err)
	}
	if page, err := f.svc.ReviewMemoryForAI(ctx, me, AIPathMCP, 0, false, 0, 0); err != nil || !page.Paused || len(page.Topics) != 0 {
		t.Fatalf("paused: %+v %v", page, err)
	}
	sameState(t, before, f.memoryState(), "reading")
}

func TestApplyMemoryReviewAndUndo(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	machines, habits, address := f.reviewTopics(t)
	extra := f.topic(f.owner, "Máy móc", "- 2026-08-01: Có thêm iPad mini.")
	before := f.memoryState()

	changes := []ReviewChange{
		// The fact said twice: the older copy goes, the later one stays.
		{Kind: ReviewRemoveLine, TopicID: machines.ID, Topic: "Máy tính", Version: 1, Lines: []int{1}, Before: []string{line(machinesText, 1)},
			Reason: "trùng", Evidence: []LineRef{ref(machines, 2, line(machinesText, 2))}},
		// Then and now: the M1 line is marked by the later Mac mini line.
		{Kind: ReviewMarkOutdated, TopicID: machines.ID, Topic: "Máy tính", Version: 1, Lines: []int{2}, Before: []string{line(machinesText, 2)},
			Reason: "máy chính đã đổi", Evidence: []LineRef{ref(machines, 3, line(machinesText, 3))}},
		// The contradiction is settled by the later line.
		{Kind: ReviewRewriteLine, TopicID: habits.ID, Topic: "Thói quen", Version: 1, Lines: []int{3}, Before: []string{line(habitsText, 3)},
			After: "Từng commit theo conventional commits, đã bỏ.", Reason: "mâu thuẫn với mục sau", Evidence: []LineRef{ref(habits, 4, line(habitsText, 4))}},
		// A topic on the same subject joins the other.
		{Kind: ReviewMergeTopics, TopicID: machines.ID, Topic: "Máy tính", Version: 1, SourceTopicID: extra.ID, SourceTopic: "Máy móc", SourceVersion: 1, Reason: "cùng chủ đề"},
	}
	logged := len(f.events())
	res, err := f.svc.ApplyMemoryReview(ctx, me, changes, "op-review")
	if err != nil {
		t.Fatal(err)
	}
	// What AI could read is taken out: logged for a restored copy.
	if kinds := f.eventKinds(logged); !slices.Equal(kinds, []string{EventMemoryUndo, EventMemoryUndo, EventTrash}) {
		t.Fatalf("logged %v", kinds)
	}
	if res.Changes != 4 || len(res.Written) != 2 || len(res.Trashed) != 1 || res.Trashed[0].ID != extra.ID || res.UndoToken == "" {
		t.Fatalf("applied %+v", res)
	}
	want := "- 2026-03-10: Dùng MacBook Pro M1 làm máy chính. (có thể đã cũ: xem mục ngày 2026-06-02)\n" +
		"- 2026-06-02: Máy chính là Mac mini M4.\n- 2026-08-01: Có thêm iPad mini."
	if md := f.markdownOf(machines.ID); md != want {
		t.Fatalf("machines:\n%s", md)
	}
	if md := f.markdownOf(habits.ID); !strings.Contains(md, "- 2026-04-01: Từng commit theo conventional commits, đã bỏ.") ||
		!strings.Contains(md, "cà phê đen") || !strings.Contains(md, "trà đen") {
		t.Fatalf("habits:\n%s", md)
	}
	if md := f.markdownOf(address.ID); md != addressText {
		t.Fatalf("an untouched topic changed: %s", md)
	}
	// The same operation id answers again, without writing nor a token.
	again, err := f.svc.ApplyMemoryReview(ctx, me, changes, "op-review")
	if err != nil || again.UndoToken != "" || again.Changes != 4 {
		t.Fatalf("retry %+v %v", again, err)
	}

	// The undo of the batch puts everything back as it was.
	if _, err := f.svc.UndoMemory(ctx, Viewer{f.other}, res.UndoToken, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another user's undo: %v", err)
	}
	if _, err := f.svc.UndoMemory(ctx, me, res.UndoToken, ""); err != nil {
		t.Fatal(err)
	}
	after := f.memoryState()
	for _, d := range []Document{machines, habits, extra} {
		if f.markdownOf(d.ID) != before[d.ID+":false:1"] {
			t.Fatalf("%s not restored: %q", d.Title, f.markdownOf(d.ID))
		}
	}
	if f.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND deleted_at IS NULL`, extra.ID) != 1 || len(after) != len(before) {
		t.Fatal("the merged topic is not back")
	}
	if _, err := f.svc.UndoMemory(ctx, me, res.UndoToken, ""); !errors.Is(err, ErrUndoUsed) {
		t.Fatalf("used twice: %v", err)
	}
}

func TestMarkingAMarkedLineAgainChangesNothing(t *testing.T) {
	f := open(t)
	text := "- 2026-03-10: Dùng MacBook Pro M1. (có thể đã cũ: xem mục ngày 2026-06-02)\n- 2026-06-02: Máy chính là Mac mini M4."
	d := f.topic(f.owner, "Máy tính", text)
	res, err := f.svc.ApplyMemoryReview(context.Background(), Viewer{f.owner}, []ReviewChange{{
		Kind: ReviewMarkOutdated, TopicID: d.ID, Topic: "Máy tính", Version: 1, Lines: []int{1}, Before: []string{line(text, 1)},
		Reason: "đã có mục sau", Evidence: []LineRef{ref(d, 2, line(text, 2))},
	}}, "op-marked-again")
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Written) != 0 || f.markdownOf(d.ID) != text {
		t.Fatalf("marked again: %+v\n%s", res, f.markdownOf(d.ID))
	}
}

func TestApplyMemoryReviewAllOrNothing(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	machines, habits, _ := f.reviewTopics(t)
	removeDup := ReviewChange{Kind: ReviewRemoveLine, TopicID: machines.ID, Topic: "Máy tính", Version: 1, Lines: []int{1},
		Before: []string{line(machinesText, 1)}, Reason: "trùng", Evidence: []LineRef{ref(machines, 2, line(machinesText, 2))}}
	// The two drinks are only alike in words: nothing proposes them, nothing changes them.
	if _, err := f.svc.EditDocument(ctx, me, habits.ID, Edit{BaseVersion: 1, Title: "Thói quen", Markdown: habitsText + "\n- 2026-12-01: Thêm."}, ""); err != nil {
		t.Fatal(err)
	}
	note := f.doc(f.owner, "Ghi chú", line(machinesText, 1)+"\n"+line(machinesText, 2))
	before := f.memoryState()
	stale := ReviewChange{Kind: ReviewRemoveLine, TopicID: habits.ID, Topic: "Thói quen", Version: 1, Lines: []int{3},
		Before: []string{line(habitsText, 3)}, Reason: "cũ", Evidence: []LineRef{ref(habits, 4, line(habitsText, 4))}}

	cases := []struct {
		name    string
		changes []ReviewChange
		want    error
	}{
		{"a topic at an older version", []ReviewChange{removeDup, stale}, ErrMemoryChanged},
		{"a line that is not as read", []ReviewChange{func() ReviewChange { c := removeDup; c.Before = []string{"- khác"}; return c }()}, ErrMemoryChanged},
		{"evidence that is not as read", []ReviewChange{func() ReviewChange {
			c := removeDup
			c.Evidence = []LineRef{ref(machines, 2, "- 2026-03-10: khác")}
			return c
		}()}, ErrMemoryChanged},
		{"a title that is not as read", []ReviewChange{func() ReviewChange { c := removeDup; c.Topic = "Máy"; return c }()}, ErrMemoryChanged},
		{"a removal without evidence", []ReviewChange{func() ReviewChange { c := removeDup; c.Evidence = nil; return c }()}, ErrInvalid},
		{"outdated without evidence", []ReviewChange{{Kind: ReviewMarkOutdated, TopicID: machines.ID, Topic: "Máy tính", Version: 1,
			Lines: []int{1}, Before: []string{line(machinesText, 1)}, Reason: "cũ"}}, ErrInvalid},
		// Both true at different times on the same day: not evidence of an older fact.
		{"outdated by a line of no later date", []ReviewChange{{Kind: ReviewMarkOutdated, TopicID: machines.ID, Topic: "Máy tính", Version: 1,
			Lines: []int{2}, Before: []string{line(machinesText, 2)}, Reason: "cũ", Evidence: []LineRef{ref(machines, 1, line(machinesText, 1))}}}, ErrInvalid},
		{"evidence removed by the same batch", []ReviewChange{removeDup, {Kind: ReviewRemoveLine, TopicID: machines.ID, Topic: "Máy tính", Version: 1,
			Lines: []int{2}, Before: []string{line(machinesText, 2)}, Reason: "trùng", Evidence: []LineRef{ref(machines, 3, line(machinesText, 3))}}}, ErrInvalid},
		{"a line changed twice", []ReviewChange{removeDup, func() ReviewChange {
			c := removeDup
			c.Evidence = []LineRef{ref(machines, 3, line(machinesText, 3))}
			return c
		}()}, ErrInvalid},
		{"a secret", []ReviewChange{{Kind: ReviewRewriteLine, TopicID: machines.ID, Topic: "Máy tính", Version: 1, Lines: []int{1},
			Before: []string{line(machinesText, 1)}, After: "password: hunter2hunter2", Reason: "x"}}, ErrSecret},
		{"a date in after", []ReviewChange{{Kind: ReviewRewriteLine, TopicID: machines.ID, Topic: "Máy tính", Version: 1, Lines: []int{1},
			Before: []string{line(machinesText, 1)}, After: "2026-01-01: x", Reason: "x"}}, ErrInvalid},
		{"too many changes", slices.Repeat([]ReviewChange{removeDup}, MaxReviewChanges+1), ErrInvalid},
		{"an invisible character in after", []ReviewChange{{Kind: ReviewRewriteLine, TopicID: machines.ID, Topic: "Máy tính", Version: 1, Lines: []int{1},
			Before: []string{line(machinesText, 1)}, After: "Dùng Mac\u202e mini", Reason: "x"}}, ErrInvalid},
		{"a zero-width character in after", []ReviewChange{{Kind: ReviewRewriteLine, TopicID: machines.ID, Topic: "Máy tính", Version: 1, Lines: []int{1},
			Before: []string{line(machinesText, 1)}, After: "Dùng\u200bMac", Reason: "x"}}, ErrInvalid},
		{"after not as it would be written", []ReviewChange{{Kind: ReviewRewriteLine, TopicID: machines.ID, Topic: "Máy tính", Version: 1, Lines: []int{1},
			Before: []string{line(machinesText, 1)}, After: "Dùng  Mac\nmini", Reason: "x"}}, ErrInvalid},
		{"a note that is no memory topic", []ReviewChange{func() ReviewChange { c := removeDup; c.TopicID, c.Topic = note.ID, note.Title; return c }()}, ErrMemoryChanged},
		{"an id that does not exist", []ReviewChange{func() ReviewChange { c := removeDup; c.TopicID = newUUID(); return c }()}, ErrMemoryChanged},
	}
	for _, c := range cases {
		if _, err := f.svc.ApplyMemoryReview(ctx, me, c.changes, ""); !errors.Is(err, c.want) {
			t.Fatalf("%s: %v, want %v", c.name, err, c.want)
		}
		sameState(t, before, f.memoryState(), c.name)
	}

	// Shared, hidden or paused: refused, nothing changes.
	f.publish(machines.ID)
	if _, err := f.svc.ApplyMemoryReview(ctx, me, []ReviewChange{removeDup}, ""); !errors.Is(err, ErrShared) {
		t.Fatalf("shared: %v", err)
	}
	f.exec(`UPDATE kb.documents SET is_public = false, hidden_from_ai = true WHERE id = $1`, machines.ID)
	if _, err := f.svc.ApplyMemoryReview(ctx, me, []ReviewChange{removeDup}, ""); !errors.Is(err, ErrMemoryChanged) {
		t.Fatalf("hidden from AI: %v", err)
	}
	f.exec(`UPDATE kb.documents SET hidden_from_ai = false WHERE id = $1`, machines.ID)
	on := true
	if _, err := f.svc.SetMemorySettings(ctx, me, MemorySettingsChange{Paused: &on}, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.ApplyMemoryReview(ctx, me, []ReviewChange{removeDup}, ""); !errors.Is(err, ErrMemoryPaused) {
		t.Fatalf("paused: %v", err)
	}
	if _, err := f.svc.ApplyMemoryReview(ctx, Viewer{f.other}, []ReviewChange{removeDup}, ""); !errors.Is(err, ErrMemoryChanged) {
		t.Fatalf("another user's topic: %v", err)
	}
	sameState(t, before, f.memoryState(), "refused")
}

func TestUndoMemoryReviewIsStaleOnceATopicMovesOn(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	machines, _, _ := f.reviewTopics(t)
	res, err := f.svc.ApplyMemoryReview(ctx, me, []ReviewChange{{Kind: ReviewMergeLines, TopicID: machines.ID, Topic: "Máy tính", Version: 1,
		Lines: []int{1, 2}, Before: []string{line(machinesText, 1), line(machinesText, 2)}, After: "Dùng MacBook Pro M1 làm máy chính.", Reason: "trùng"}}, "")
	if err != nil {
		t.Fatal(err)
	}
	if md := f.markdownOf(machines.ID); md != "- 2026-03-10: Dùng MacBook Pro M1 làm máy chính.\n"+line(machinesText, 3) {
		t.Fatalf("merged lines:\n%s", md)
	}
	if _, err := f.svc.Remember(ctx, me, RememberFact{Topic: "Máy tính", Fact: "Thêm màn hình."}, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.UndoMemory(ctx, me, res.UndoToken, ""); !errors.Is(err, ErrUndoStale) {
		t.Fatalf("a topic written since: %v", err)
	}
	if f.count(`SELECT count(*) FROM kb.memory_undos WHERE batch_hash = $1 AND used_at IS NULL`, undoTokenHash(res.UndoToken)) != 1 {
		t.Fatal("a refused undo spent its token")
	}
}

func TestUndoMemoryReviewWholeOrNothing(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	machines, _, _ := f.reviewTopics(t)
	extra := f.topic(f.owner, "Máy móc", "- 2026-08-01: Có thêm iPad mini.")
	res, err := f.svc.ApplyMemoryReview(ctx, me, []ReviewChange{
		{Kind: ReviewMergeTopics, TopicID: machines.ID, Topic: "Máy tính", Version: 1, SourceTopicID: extra.ID, SourceTopic: "Máy móc", SourceVersion: 1, Reason: "cùng chủ đề"},
	}, "")
	if err != nil {
		t.Fatal(err)
	}
	// A token made up from the batch's token and a topic names no single row.
	for _, d := range []Document{machines, extra} {
		if _, err := f.svc.UndoMemory(ctx, me, res.UndoToken+":"+d.ID, ""); !errors.Is(err, ErrNotFound) {
			t.Fatalf("a crafted token for %s: %v", d.Title, err)
		}
	}
	if f.count(`SELECT count(*) FROM kb.memory_undos WHERE batch_hash = $1 AND used_at IS NULL`, undoTokenHash(res.UndoToken)) != 2 {
		t.Fatal("a crafted token spent a row of the batch")
	}
	// The merged topic is deleted for good from the trash: the batch can no
	// longer go back whole, so nothing goes back.
	if err := f.svc.PurgeFromTrash(ctx, me, extra.ID, ""); err != nil {
		t.Fatal(err)
	}
	merged := f.markdownOf(machines.ID)
	if _, err := f.svc.UndoMemory(ctx, me, res.UndoToken, ""); !errors.Is(err, ErrUndoStale) {
		t.Fatalf("undo with a topic gone: %v", err)
	}
	if f.markdownOf(machines.ID) != merged {
		t.Fatal("a refused undo changed a topic")
	}
}
