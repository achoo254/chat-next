package kb

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"
)

// memoryCollection returns the memory collection of owner, made on first use
// as the AI tools make it.
func (f *fixture) memoryCollection(owner int64) string {
	f.t.Helper()
	var id string
	err := f.st.Pool().QueryRow(context.Background(), `SELECT id::text FROM kb.collections WHERE owner_id = $1 AND purpose = 'memory'`, owner).Scan(&id)
	if err == nil {
		return id
	}
	id = newUUID()
	f.exec(`INSERT INTO kb.collections (id, tenant_id, owner_id, name, purpose) VALUES ($1, $2, $3, 'Trí nhớ', 'memory')`, id, tenant, owner)
	return id
}

// topic makes a memory topic of owner with its facts and tags.
func (f *fixture) topic(owner int64, title, markdown string, tags ...string) Document {
	f.t.Helper()
	d := f.doc(owner, title, markdown)
	f.exec(`UPDATE kb.documents SET collection_id = $2 WHERE id = $1`, d.ID, f.memoryCollection(owner))
	for _, tag := range tags {
		f.exec(`INSERT INTO kb.tags (document_id, tag) VALUES ($1, $2)`, d.ID, tag)
	}
	return d
}

// remembered records a memory write of owner on doc and returns its undo
// token, as the AI tools leave it.
func (f *fixture) remembered(owner int64, doc, action string, previous *int, written int, line string, expires time.Time) string {
	f.t.Helper()
	token := "tok-" + newUUID()
	f.exec(`INSERT INTO kb.memory_undos (token_hash, user_id, document_id, action, previous_version, written_version, line, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, undoTokenHash(token), owner, doc, action, previous, written, line, expires)
	return token
}

func (f *fixture) markdownOf(id string) string {
	f.t.Helper()
	d, err := f.svc.GetDocument(context.Background(), Viewer{f.owner}, id)
	if err != nil {
		f.t.Fatal(err)
	}
	return d.Markdown
}

func (f *fixture) eventKinds(from int) []string {
	var out []string
	for _, ev := range f.events()[from:] {
		out = append(out, ev.Kind)
	}
	return out
}

func TestMemoryTopicsAreTheOwnersOnly(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	f.doc(f.owner, "Not memory", "- a fact elsewhere")
	work := f.topic(f.owner, "Công việc", "- 2026-11-01: Họp sáng thứ Hai.\n- 2026-11-02: Dùng PC Windows.\n- 2026-11-03: Thích trà.")
	group := f.topic(f.owner, "Nhóm", "- 2026-11-04: Nhóm họp thứ Ba.", "chat:45", "sensitive")
	f.topic(f.other, "Của người khác", "- 2026-11-05: x")
	gone := f.topic(f.owner, "Đã xoá", "- 2026-11-06: x")
	if _, err := f.svc.TrashDocument(ctx, Viewer{f.owner}, gone.ID, ""); err != nil {
		t.Fatal(err)
	}

	m, err := f.svc.GetMemory(ctx, Viewer{f.owner})
	if err != nil {
		t.Fatal(err)
	}
	if m.Paused || m.Sensitive {
		t.Fatalf("settings %+v, want both off", m.MemorySettings)
	}
	byID := map[string]MemoryTopic{}
	for _, tp := range m.Topics {
		byID[tp.ID] = tp
	}
	if len(m.Topics) != 2 {
		t.Fatalf("topics %+v, want the two live ones of the owner", m.Topics)
	}
	if w := byID[work.ID]; w.Items != 3 || w.ChatID != 0 || w.Sensitive || w.Summary != "2026-11-02: Dùng PC Windows. · 2026-11-03: Thích trà." {
		t.Fatalf("work topic %+v", w)
	}
	if g := byID[group.ID]; g.Items != 1 || g.ChatID != 45 || !g.Sensitive {
		t.Fatalf("group topic %+v", g)
	}
	if m, err := f.svc.GetMemory(ctx, Viewer{f.operator}); err != nil || len(m.Topics) != 0 {
		t.Fatalf("an operator sees %+v %v", m.Topics, err)
	}
	if _, err := f.svc.GetMemory(ctx, Guest); !errors.Is(err, ErrForbidden) {
		t.Fatalf("a guest: %v", err)
	}
}

func TestMemorySettingsLogWhatTheyTakeAway(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	on, off := true, false
	steps := []struct {
		change MemorySettingsChange
		want   MemorySettings
		logged []string
	}{
		{MemorySettingsChange{Sensitive: &on}, MemorySettings{Sensitive: true}, nil},
		{MemorySettingsChange{Paused: &on}, MemorySettings{Paused: true, Sensitive: true}, []string{EventMemoryPause}},
		{MemorySettingsChange{Paused: &on}, MemorySettings{Paused: true, Sensitive: true}, nil},
		{MemorySettingsChange{Paused: &off, Sensitive: &off}, MemorySettings{}, []string{EventMemorySensitiveOff}},
	}
	for i, st := range steps {
		before := len(f.events())
		got, err := f.svc.SetMemorySettings(ctx, me, st.change, "")
		if err != nil || got != st.want {
			t.Fatalf("step %d: %+v %v, want %+v", i, got, err, st.want)
		}
		if kinds := f.eventKinds(before); !slices.Equal(kinds, st.logged) {
			t.Fatalf("step %d logged %v, want %v", i, kinds, st.logged)
		}
	}
	if m, err := f.svc.GetMemory(ctx, Viewer{f.other}); err != nil || m.Paused || m.Sensitive {
		t.Fatalf("another user's settings changed: %+v %v", m, err)
	}
}

func TestUndoMemory(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	later := f.clock.Add(time.Hour)
	one := 1

	// An append the topic still ends with goes back to the version before.
	topic := f.topic(f.owner, "Nhà", "- 2026-11-01: Máy nước nóng gián tiếp.")
	if _, err := f.svc.EditDocument(ctx, me, topic.ID, Edit{BaseVersion: 1, Title: "Nhà", Markdown: "- 2026-11-01: Máy nước nóng gián tiếp.\n- 2026-12-01: Ghi nhầm."}, ""); err != nil {
		t.Fatal(err)
	}
	token := f.remembered(f.owner, topic.ID, "appended", &one, 2, "- 2026-12-01: Ghi nhầm.", later)
	if _, err := f.svc.UndoMemory(ctx, Viewer{f.other}, token, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another user's undo: %v", err)
	}
	before := len(f.events())
	res, err := f.svc.UndoMemory(ctx, me, token, "op-undo")
	if err != nil || res.Trashed || res.DocumentID != topic.ID {
		t.Fatalf("undo: %+v %v", res, err)
	}
	if md := f.markdownOf(topic.ID); md != "- 2026-11-01: Máy nước nóng gián tiếp." {
		t.Fatalf("after the undo: %q", md)
	}
	if kinds := f.eventKinds(before); !slices.Equal(kinds, []string{EventMemoryUndo}) {
		t.Fatalf("logged %v", kinds)
	}
	if again, err := f.svc.UndoMemory(ctx, me, token, "op-undo"); err != nil || again != res {
		t.Fatalf("the same operation again: %+v %v", again, err)
	}
	if _, err := f.svc.UndoMemory(ctx, me, token, ""); !errors.Is(err, ErrUndoUsed) {
		t.Fatalf("a used token: %v", err)
	}

	// An older write takes out only its own line once the topic moved on.
	if _, err := f.svc.EditDocument(ctx, me, topic.ID, Edit{BaseVersion: 3, Title: "Nhà",
		Markdown: "- 2026-11-01: Máy nước nóng gián tiếp.\n- 2026-12-01: Điều cũ.\n- 2026-12-01: Điều mới."}, ""); err != nil {
		t.Fatal(err)
	}
	three := 3
	older := f.remembered(f.owner, topic.ID, "appended", &three, 4, "- 2026-12-01: Điều cũ.", later)
	if _, err := f.svc.EditDocument(ctx, me, topic.ID, Edit{BaseVersion: 4, Title: "Nhà",
		Markdown: "- 2026-11-01: Máy nước nóng gián tiếp.\n- 2026-12-01: Điều cũ.\n- 2026-12-01: Điều mới.\n- 2026-12-01: Sau nữa."}, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.UndoMemory(ctx, me, older, ""); err != nil {
		t.Fatal(err)
	}
	if md := f.markdownOf(topic.ID); strings.Contains(md, "Điều cũ") || !strings.Contains(md, "Điều mới") || !strings.Contains(md, "Sau nữa") {
		t.Fatalf("after the older undo: %q", md)
	}

	// A fact the owner already took out: stale, and the token stays.
	gone := f.remembered(f.owner, topic.ID, "appended", &three, 4, "- 2026-12-01: Không còn.", later)
	if _, err := f.svc.UndoMemory(ctx, me, gone, ""); !errors.Is(err, ErrUndoStale) {
		t.Fatalf("a fact no longer there: %v", err)
	}
	if f.count(`SELECT count(*) FROM kb.memory_undos WHERE token_hash = $1 AND used_at IS NULL`, undoTokenHash(gone)) != 1 {
		t.Fatal("a refused undo spent its token")
	}
	expired := f.remembered(f.owner, topic.ID, "appended", &three, 4, "- 2026-12-01: Điều mới.", f.clock)
	if _, err := f.svc.UndoMemory(ctx, me, expired, ""); !errors.Is(err, ErrUndoExpired) {
		t.Fatalf("an expired token: %v", err)
	}
	if _, err := f.svc.UndoMemory(ctx, me, "no-such-token", ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("an unknown token: %v", err)
	}

	// A topic the write made goes to the trash.
	made := f.topic(f.owner, "Mới", "- 2026-12-01: Không cần.")
	created := f.remembered(f.owner, made.ID, "created", nil, 1, "- 2026-12-01: Không cần.", later)
	before = len(f.events())
	if res, err := f.svc.UndoMemory(ctx, me, created, ""); err != nil || !res.Trashed {
		t.Fatalf("undo of a new topic: %+v %v", res, err)
	}
	if kinds := f.eventKinds(before); !slices.Equal(kinds, []string{EventTrash}) {
		t.Fatalf("logged %v", kinds)
	}
	if f.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND deleted_at IS NOT NULL`, made.ID) != 1 {
		t.Fatal("the new topic is not in the trash")
	}
}

func TestForgetMemory(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	a := f.topic(f.owner, "A", "- x")
	b := f.topic(f.owner, "B", "- y")
	keep := f.doc(f.owner, "Not memory", "- z")
	theirs := f.topic(f.other, "Theirs", "- w")
	before := len(f.events())
	n, err := f.svc.ForgetMemory(ctx, Viewer{f.owner}, "")
	if err != nil || n != 2 {
		t.Fatalf("forget: %d %v", n, err)
	}
	if kinds := f.eventKinds(before); !slices.Equal(kinds, []string{EventTrash, EventTrash}) {
		t.Fatalf("logged %v", kinds)
	}
	if f.count(`SELECT count(*) FROM kb.documents WHERE id = ANY($1::uuid[]) AND deleted_at IS NOT NULL`, []string{a.ID, b.ID}) != 2 {
		t.Fatal("a topic stayed")
	}
	if f.count(`SELECT count(*) FROM kb.documents WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`, []string{keep.ID, theirs.ID}) != 2 {
		t.Fatal("forgetting took more than the user's memory")
	}
	if n, err := f.svc.ForgetMemory(ctx, Viewer{f.owner}, ""); err != nil || n != 0 {
		t.Fatalf("nothing left to forget: %d %v", n, err)
	}
}

// A copy restored from before an undo or a pause is set back to them: the
// topic that may still hold the fact is hidden from AI, the memory paused.
func TestReplayMemoryChanges(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	one := 1
	topic := f.topic(f.owner, "Nhà", "- a")
	if _, err := f.svc.EditDocument(ctx, me, topic.ID, Edit{BaseVersion: 1, Title: "Nhà", Markdown: "- a\n- b"}, ""); err != nil {
		t.Fatal(err)
	}
	token := f.remembered(f.owner, topic.ID, "appended", &one, 2, "- b", f.clock.Add(time.Hour))
	seq, hash := f.markNow()
	if _, err := f.svc.UndoMemory(ctx, me, token, ""); err != nil {
		t.Fatal(err)
	}
	on := true
	if _, err := f.svc.SetMemorySettings(ctx, me, MemorySettingsChange{Paused: &on}, ""); err != nil {
		t.Fatal(err)
	}
	f.exec(`DELETE FROM kb.versions WHERE document_id = $1 AND version = 3`, topic.ID)
	f.wholeRestore(seq, hash, `DELETE FROM kb.memory_settings WHERE user_id = $1`, f.owner)
	rep := f.replay(ReplayOptions{GnupgHome: testKeys(t).home})
	if !rep.Open || rep.Applied[EventMemoryUndo] != 1 || rep.Applied[EventMemoryPause] != 1 {
		t.Fatalf("report %+v", rep)
	}
	if f.count(`SELECT count(*) FROM kb.documents WHERE id = $1 AND hidden_from_ai`, topic.ID) != 1 {
		t.Fatal("the topic with the taken-back fact is not hidden from AI")
	}
	if f.count(`SELECT count(*) FROM kb.memory_settings WHERE user_id = $1 AND paused`, f.owner) != 1 {
		t.Fatal("the memory is not paused again")
	}
}
