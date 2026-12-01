package kb

import (
	"context"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// smallSegments makes every segment of the log hold two frames (one logged
// change) for the test.
func smallSegments(t *testing.T) {
	t.Helper()
	before := segmentFrames
	segmentFrames = 2
	t.Cleanup(func() { segmentFrames = before })
}

// ageSegments sets the last write of every segment but the newest keep to
// at.
func (f *fixture) ageSegments(at time.Time, keepNewest int) {
	f.t.Helper()
	names, err := segments(f.logDir)
	if err != nil {
		f.t.Fatal(err)
	}
	for _, n := range names[:len(names)-keepNewest] {
		if err := os.Chtimes(n, at, at); err != nil {
			f.t.Fatal(err)
		}
	}
}

func (f *fixture) trashN(n int) {
	f.t.Helper()
	for i := range n {
		d := f.doc(f.owner, "T"+string(rune('a'+i)), "x")
		if _, err := f.svc.TrashDocument(context.Background(), Viewer{f.owner}, d.ID, ""); err != nil {
			f.t.Fatal(err)
		}
	}
}

func segmentCount(t *testing.T, dir string) int {
	t.Helper()
	names, err := segments(dir)
	if err != nil {
		t.Fatal(err)
	}
	return len(names)
}

// Old segments go once a later segment, itself older than the retention,
// confirms an event past them; the rest still reads as one chain, a restored
// copy within the retention still replays, and appends continue it.
func TestTrimRemovesOnlyWhatNoCopyNeeds(t *testing.T) {
	smallSegments(t)
	ctx := context.Background()
	f := open(t)
	f.trashN(4) // frames 1–8 in four segments; both marks at 7
	if n := segmentCount(t, f.logDir); n != 4 {
		t.Fatalf("%d segments, want 4", n)
	}

	// Nothing is older than the retention yet.
	if n, err := f.svc.trimPrivacyLog(ctx); err != nil || n != 0 {
		t.Fatalf("young log trimmed: %d %v", n, err)
	}

	f.ageSegments(f.clock.Add(-(DefaultLogKeepDays+1)*day), 1)
	// While a restore waits for its replay (the marks differ), nothing goes.
	seq, hash := f.markNow()
	f.exec(`UPDATE kb.log_mark SET log_seq = 1`)
	if n, err := f.svc.trimPrivacyLog(ctx); err != nil || n != 0 {
		t.Fatalf("trimmed while the marks differ: %d %v", n, err)
	}
	f.exec(`UPDATE kb.log_mark SET log_seq = $1, log_hash = $2`, seq, hash)

	// Segments 1 and 2 end before event 5, which the old segment 3
	// confirms; segment 3 itself is kept (only the young segment 4 follows
	// it), and so is segment 4 (the last).
	n, err := f.svc.trimPrivacyLog(ctx)
	if err != nil || n != 2 {
		t.Fatalf("trimmed %d %v, want 2", n, err)
	}
	frames, err := readLog(f.logDir)
	if err != nil {
		t.Fatalf("the rest of the log: %v", err)
	}
	if frames[0].seq != 5 || frames[len(frames)-1].seq != 8 {
		t.Fatalf("frames %d..%d, want 5..8", frames[0].seq, frames[len(frames)-1].seq)
	}
	head, err := readHead(f.logDir)
	if err != nil || head == nil || head.seq != 4 {
		t.Fatalf("head %+v %v", head, err)
	}

	// A restarted process accepts the trimmed log and continues the chain.
	f.svc = f.service()
	late := f.doc(f.owner, "Late", "x")
	mark, markHash := f.markNow()
	if _, err := f.svc.TrashDocument(ctx, Viewer{f.owner}, late.ID, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := readLog(f.logDir); err != nil {
		t.Fatalf("after an append: %v", err)
	}
	// A copy from before that change replays from the trimmed log.
	f.wholeRestore(mark, markHash, `UPDATE kb.documents SET deleted_at = NULL WHERE id = $1`, late.ID)
	if rep := f.replay(ReplayOptions{GnupgHome: testKeys(t).home}); !rep.Open || !rep.Complete || rep.Applied[EventTrash] != 1 {
		t.Fatalf("replay after a trim: %+v", rep)
	}

	// A copy older than what was removed no longer replays: everything is
	// made private and nothing is applied.
	f.wholeRestore(2, frames[0].prev, `SELECT 1`)
	rep := f.replay(ReplayOptions{GnupgHome: testKeys(t).home, KBOnly: true})
	if rep.Complete || !rep.AllPrivate {
		t.Fatalf("a copy older than the log: %+v", rep)
	}
}

// The live database's frame is never removed, whatever the age of the
// files: a log without the frame both marks name would close the knowledge
// base.
func TestTrimKeepsTheFrameTheDatabaseNames(t *testing.T) {
	smallSegments(t)
	ctx := context.Background()
	f := open(t)
	f.trashN(3)
	f.ageSegments(f.clock.Add(-(DefaultLogKeepDays+1)*day), 0)
	// Pretend the database stands at event 3: segments from it on stay.
	frames := f.frames()
	f.exec(`UPDATE kb_anchor SET log_seq = 3, log_hash = $1`, frames[2].hash)
	f.exec(`UPDATE kb.log_mark SET log_seq = 3, log_hash = $1`, frames[2].hash)
	if n, err := f.svc.trimPrivacyLog(ctx); err != nil || n != 1 {
		t.Fatalf("trimmed %d %v, want only the segment before event 3", n, err)
	}
	if _, ok := findFrame(f.frames(), 3); !ok {
		t.Fatal("the frame the database names was removed")
	}
}

// A crash after the head file and before the files went leaves frames the
// head covers: they are skipped when they agree with it, and damage when
// they do not.
func TestHeadFileAfterACrash(t *testing.T) {
	smallSegments(t)
	f := open(t)
	f.trashN(2)
	frames := f.frames()
	write := func(body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(f.logDir, headName), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(`{"seq":2,"hash":"` + hex.EncodeToString(frames[1].hash) + `"}`)
	got, err := readLog(f.logDir)
	if err != nil || got[0].seq != 3 {
		t.Fatalf("skipped frames: first %d, %v", got[0].seq, err)
	}
	write(`{"seq":2,"hash":"` + strings.Repeat("ab", 32) + `"}`)
	if _, err := readLog(f.logDir); !errors.Is(err, ErrLogDamaged) {
		t.Fatalf("a head that disagrees: %v", err)
	}
	write(`not json`)
	if _, err := readLog(f.logDir); !errors.Is(err, ErrLogDamaged) {
		t.Fatalf("a damaged head: %v", err)
	}
}

func TestLogRetentionBelowTheDumpsIsRefused(t *testing.T) {
	dir := t.TempDir()
	cfg := LogConfig{Dir: filepath.Join(dir, "log"), Recipient: testKeys(t).recipient, KeepDays: MinLogKeepDays - 1}
	if _, err := openPrivacyLog(cfg); err == nil || !strings.Contains(err.Error(), "14") {
		t.Fatalf("13 days: %v", err)
	}
	cfg.KeepDays = MinLogKeepDays
	if l, err := openPrivacyLog(cfg); err != nil || l.keep != MinLogKeepDays*day {
		t.Fatalf("14 days: %v", err)
	}
	cfg.KeepDays = 0
	if l, err := openPrivacyLog(cfg); err != nil || l.keep != DefaultLogKeepDays*day {
		t.Fatalf("default: %v", err)
	}
}
