package kb

import (
	"bytes"
	"context"
	"strings"
	"testing"
)

func TestAIReadCounts(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	a, b := f.doc(f.owner, "Một", "x"), f.doc(f.owner, "Hai", "y")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(f.svc.CountAISearch(ctx, me, CallerTerminal, []string{b.ID, a.ID}))
	must(f.svc.CountAISearch(ctx, me, CallerTerminal, []string{a.ID}))
	must(f.svc.CountAISearch(ctx, me, CallerTerminal, nil))
	must(f.svc.CountAIOpen(ctx, me, CallerTerminal, a.ID))
	must(f.svc.CountAIOpen(ctx, me, CallerMachine, a.ID))
	// A document deleted since it was read counts nothing and fails nothing.
	must(f.svc.CountAIOpen(ctx, me, CallerSession, "00000000-0000-4000-8000-000000000001"))

	if n := f.count(`SELECT count(*) FROM kb.ai_searches WHERE user_id = $1 AND caller = 'terminal' AND searches = 3 AND empty = 1`, f.owner); n != 1 {
		t.Fatal("searches are not summed by day and caller")
	}
	if n := f.count(`SELECT count(*) FROM kb.ai_reads WHERE document_id = $1 AND caller = 'terminal' AND found = 2 AND opened = 1`, a.ID); n != 1 {
		t.Fatal("the terminal's counts of the first document are wrong")
	}
	if n := f.count(`SELECT count(*) FROM kb.ai_reads WHERE document_id = $1 AND caller = 'machine' AND found = 0 AND opened = 1`, a.ID); n != 1 {
		t.Fatal("the machine's read is not kept apart")
	}
	if n := f.count(`SELECT count(*) FROM kb.ai_reads`); n != 3 {
		t.Fatalf("%d rows, want 3", n)
	}

	sink := &zipSink{entries: map[string]*bytes.Buffer{}}
	must(f.svc.ExportAccount(ctx, f.owner, sink))
	if got := sink.entries["kb/ai_reads.json"].String(); !strings.Contains(got, a.ID) {
		t.Fatalf("export %s", got)
	}
	if got := sink.entries["kb/ai_searches.json"].String(); !strings.Contains(got, `"terminal"`) {
		t.Fatalf("export %s", got)
	}

	// A year later the counts go.
	f.exec(`UPDATE kb.ai_reads SET day = $1 WHERE document_id = $2`, f.clock.Add(-(aiReadDays+2)*day), b.ID)
	f.exec(`UPDATE kb.ai_searches SET day = $1`, f.clock.Add(-(aiReadDays+2)*day))
	if _, err := f.svc.PurgeExpired(ctx); err != nil {
		t.Fatal(err)
	}
	if r, s := f.count(`SELECT count(*) FROM kb.ai_reads`), f.count(`SELECT count(*) FROM kb.ai_searches`); r != 2 || s != 0 {
		t.Fatalf("after the purge: %d reads, %d searches", r, s)
	}

	must(f.svc.CountAISearch(ctx, me, CallerSession, nil))
	f.deleteAccount(f.owner)
	if _, err := f.svc.DeleteAccount(ctx, f.owner); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT (SELECT count(*) FROM kb.ai_reads) + (SELECT count(*) FROM kb.ai_searches)`); n != 0 {
		t.Fatalf("%d counts left after the account", n)
	}
	isErr(t, f.svc.CountAIOpen(ctx, me, CallerSession, a.ID), ErrForbidden, "a deleted account")
}

func TestAICallerOf(t *testing.T) {
	for name, want := range map[string]AICaller{"session": CallerSession, "terminal": CallerTerminal, "machine": CallerMachine, "": CallerOther, "x": CallerOther} {
		if got := AICallerOf(name); got != want {
			t.Errorf("%q: %s, want %s", name, got, want)
		}
	}
}
