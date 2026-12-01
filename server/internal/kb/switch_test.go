package kb

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

func TestSwitchAllows(t *testing.T) {
	type want struct{ content, imp, del, owner, others bool }
	for _, c := range []struct {
		s    Switch
		want want
	}{
		{Switch{State: StateLegacy}, want{}},
		{Switch{State: StateFrozen}, want{imp: true, del: true}},
		{Switch{State: StateFrozen, Hold: true}, want{del: true}},
		{Switch{State: StateChatRead}, want{del: true, owner: true, others: true}},
		{Switch{State: StateChatRead, Hold: true}, want{del: true, owner: true}},
		{Switch{State: StateChat}, want{content: true, del: true, owner: true, others: true}},
		{Switch{State: StateChat, Hold: true}, want{del: true, owner: true}},
		{Switch{State: "future"}, want{}},
	} {
		got := want{c.s.AllowsWrite(OpContent), c.s.AllowsWrite(OpImport), c.s.AllowsWrite(OpDeleteAccount), c.s.AllowsRead(false), c.s.AllowsRead(true)}
		if got != c.want {
			t.Errorf("%+v: got %+v, want %+v", c.s, got, c.want)
		}
	}
}

// writeMark is a write through the gate that leaves a row behind.
func writeMark(ctx context.Context, f *fixture, op Op) error {
	return f.svc.write(ctx, op, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO kb.operations (user_id, op_id, kind, request_hash) VALUES ($1, $2, 'mark', $3)`,
			f.owner, newUUID(), make([]byte, 32))
		return err
	})
}

func TestSwitchMovesAndWrites(t *testing.T) {
	ctx := context.Background()
	states := []State{StateLegacy, StateFrozen, StateChatRead, StateChat}
	route := map[State][]State{StateLegacy: toChat[:1], StateFrozen: toChat[:2], StateChatRead: toChat[:3], StateChat: toChat}
	allowed := map[State][]State{StateLegacy: {StateFrozen}, StateFrozen: {StateChatRead, StateLegacy}, StateChatRead: {StateChat, StateLegacy}}
	f := newFixture(t)
	for _, from := range states {
		for _, target := range states {
			if target == from {
				continue
			}
			f.exec(`UPDATE kb_anchor SET switch_epoch = 0, switch_state = ''`)
			f.path = filepath.Join(t.TempDir(), "switch.json")
			f.svc = f.service()
			f.to(route[from]...)
			before, err := ReadSwitch(f.path)
			if err != nil {
				t.Fatal(err)
			}
			err = Change(ctx, f.connect, f.path, func(s Switch) (Switch, error) { s.State = target; return s, nil })
			after, rerr := ReadSwitch(f.path)
			if rerr != nil {
				t.Fatal(rerr)
			}
			ok := false
			for _, a := range allowed[from] {
				ok = ok || a == target
			}
			if (err == nil) != ok {
				t.Fatalf("%s to %s: err=%v, allowed=%t", from, target, err, ok)
			}
			if ok && (after.Epoch != before.Epoch+1 || after.State != target) {
				t.Fatalf("%s to %s: %+v then %+v", from, target, before, after)
			}
			if !ok && after != before {
				t.Fatalf("%s to %s refused but the file changed: %+v then %+v", from, target, before, after)
			}
		}
		// What this state lets in.
		f.exec(`UPDATE kb_anchor SET switch_epoch = 0, switch_state = ''`)
		f.path = filepath.Join(t.TempDir(), "switch.json")
		f.svc = f.service()
		f.to(route[from]...)
		sw, err := ReadSwitch(f.path)
		if err != nil {
			t.Fatal(err)
		}
		for _, op := range []Op{OpContent, OpImport, OpDeleteAccount} {
			err := writeMark(ctx, f, op)
			if (err == nil) != sw.AllowsWrite(op) {
				t.Fatalf("in %s op %d: %v", from, op, err)
			}
			if err != nil {
				isErr(t, err, ErrClosed, fmt.Sprintf("in %s op %d", from, op))
			}
		}
	}
}

func TestSwitchHoldInChat(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	f.hold(true)
	isErr(t, writeMark(ctx, f, OpContent), ErrClosed, "content under hold")
	if err := writeMark(ctx, f, OpDeleteAccount); err != nil {
		t.Fatalf("account deletion under hold: %v", err)
	}
	// Holding again changes nothing and is refused.
	if err := Change(ctx, f.connect, f.path, func(s Switch) (Switch, error) { return s, nil }); err == nil {
		t.Fatal("a change to the same value was accepted")
	}
	f.hold(false)
	if err := writeMark(ctx, f, OpContent); err != nil {
		t.Fatal(err)
	}
	// chat is never left, hold or not.
	for _, s := range []State{StateLegacy, StateFrozen, StateChatRead} {
		if err := Change(ctx, f.connect, f.path, func(sw Switch) (Switch, error) { sw.State = s; return sw, nil }); err == nil {
			t.Fatalf("went back to %s", s)
		}
	}
}

func TestSwitchBadFileRefuses(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	good, err := os.ReadFile(f.path)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeMark(ctx, f, OpContent); err != nil {
		t.Fatal(err)
	}
	f.doc(f.owner, "Mine", "text")
	write := func(b []byte) func() {
		return func() {
			if err := os.WriteFile(f.path, b, 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	unknown := switchFile{Format: switchFormat, Epoch: 4, State: "future"}
	unknown.Sum = unknown.sum()
	cases := map[string]func(){
		"missing":       func() { _ = os.Remove(f.path) },
		"empty":         write(nil),
		"truncated":     write(good[:len(good)/2]),
		"bit flip":      write([]byte(strings.Replace(string(good), `"epoch":4`, `"epoch":5`, 1))),
		"hand edited":   write([]byte(strings.Replace(string(good), `"chat"`, `"legacy"`, 1))),
		"unknown field": write([]byte(strings.Replace(string(good), `{`, `{"x":1,`, 1))),
		"two objects":   write(append(append([]byte{}, good...), good...)),
		"too large":     write(append(append([]byte{}, good...), []byte(strings.Repeat(" ", maxSwitchFile))...)),
		"unknown state": write(fmt.Appendf(nil, `{"format":1,"epoch":4,"state":"future","hold":false,"sum":%q}`, unknown.Sum)),
		"unreadable":    func() { write(good)(); _ = os.Chmod(f.path, 0) },
		"a directory":   func() { _ = os.Remove(f.path); _ = os.Mkdir(f.path, 0o700) },
	}
	for name, breakIt := range cases {
		breakIt()
		werr := writeMark(ctx, f, OpContent)
		_, rerr := ReadSwitch(f.path)
		_, gerr := f.svc.ListMyDocuments(ctx, Viewer{f.owner}, "")
		cerr := Change(ctx, f.connect, f.path, func(s Switch) (Switch, error) { s.Hold = true; return s, nil })
		if !errors.Is(werr, ErrClosed) || !errors.Is(rerr, ErrClosed) || !errors.Is(gerr, ErrClosed) || cerr == nil {
			t.Fatalf("%s: write=%v read=%v list=%v change=%v", name, werr, rerr, gerr, cerr)
		}
		_ = os.Chmod(f.path, 0o600)
		_ = os.RemoveAll(f.path)
		write(good)()
	}
	if err := writeMark(ctx, f, OpContent); err != nil {
		t.Fatalf("the good file back: %v", err)
	}

	// An older file, valid on its own (a restore of the file).
	if err := writeSwitch(f.path, Switch{Epoch: 1, State: StateLegacy}); err != nil {
		t.Fatal(err)
	}
	isErr(t, writeMark(ctx, f, OpContent), ErrClosed, "old file write")
	isErr(t, Sync(ctx, f.connect, f.path), ErrClosed, "old file sync")
	if err := Change(ctx, f.connect, f.path, func(s Switch) (Switch, error) { s.State = StateFrozen; return s, nil }); err == nil {
		t.Fatal("old file: change accepted")
	}

	// A missing file is not made again once the database has seen a switch.
	_ = os.Remove(f.path)
	if err := Change(ctx, f.connect, f.path, func(s Switch) (Switch, error) { s.State = StateLegacy; return s, nil }); !errors.Is(err, ErrClosed) {
		t.Fatalf("file made again from nothing: %v", err)
	}
	// Nor once a privacy log record was applied.
	f.exec(`UPDATE kb_anchor SET switch_epoch = 0, switch_state = '', log_seq = 3`)
	if err := Change(ctx, f.connect, f.path, func(s Switch) (Switch, error) { s.State = StateLegacy; return s, nil }); !errors.Is(err, ErrClosed) {
		t.Fatalf("file made again with a log in use: %v", err)
	}
}

// A service started later (a restart) reads the same switch; a database
// restored to an earlier switch refuses writes until Sync, and may not go
// back.
func TestSwitchRestartAndDatabaseRestore(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	f.to(toChat[:3]...)
	f.to(StateChat)
	d := f.doc(f.owner, "Before", "x")
	f.svc = f.service()
	if _, err := f.svc.GetDocument(ctx, Viewer{f.owner}, d.ID); err != nil {
		t.Fatalf("after restart: %v", err)
	}
	// The database comes back from a backup taken at chat-read.
	f.exec(`UPDATE kb_anchor SET switch_epoch = 3, switch_state = 'chat-read'`)
	isErr(t, writeMark(ctx, f, OpContent), ErrClosed, "write after restore")
	_, err := f.svc.GetDocument(ctx, Viewer{f.owner}, d.ID)
	isErr(t, err, ErrClosed, "read after restore")
	for _, s := range []State{StateLegacy, StateFrozen, StateChatRead} {
		if err := Change(ctx, f.connect, f.path, func(sw Switch) (Switch, error) { sw.State = s; return sw, nil }); err == nil {
			t.Fatalf("went back to %s", s)
		}
	}
	if err := Sync(ctx, f.connect, f.path); err != nil {
		t.Fatal(err)
	}
	if err := writeMark(ctx, f, OpContent); err != nil {
		t.Fatalf("after sync: %v", err)
	}
	// The database never follows a file from before chat.
	if err := writeSwitch(f.path, Switch{Epoch: 9, State: StateLegacy}); err != nil {
		t.Fatal(err)
	}
	isErr(t, Sync(ctx, f.connect, f.path), ErrClosed, "sync away from chat")
}

func TestSwitchDurableWrite(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	f.to(StateLegacy)
	t.Cleanup(func() { durableStep = nil })

	// A failure before the rename leaves the old file and no temporary one.
	for _, failAt := range []string{"fsync-file", "rename"} {
		durableStep = func(s string) error {
			if s == failAt {
				return errors.New("injected")
			}
			return nil
		}
		if err := Change(ctx, f.connect, f.path, func(s Switch) (Switch, error) { s.State = StateFrozen; return s, nil }); err == nil {
			t.Fatalf("%s failed but the change reported success", failAt)
		}
		sw, err := ReadSwitch(f.path)
		if err != nil || sw.State != StateLegacy {
			t.Fatalf("%s: %+v %v", failAt, sw, err)
		}
		if temps, _ := filepath.Glob(filepath.Join(filepath.Dir(f.path), tempPrefix(f.path)+"*")); len(temps) != 0 {
			t.Fatalf("%s left %v", failAt, temps)
		}
	}
	// Syncing the directory fails after the rename: an error, the file holds
	// the new value, the anchor is behind and writes stay refused until Sync.
	durableStep = func(s string) error {
		if s == "fsync-dir" {
			return errors.New("injected")
		}
		return nil
	}
	if err := Change(ctx, f.connect, f.path, func(s Switch) (Switch, error) { s.State = StateFrozen; return s, nil }); err == nil {
		t.Fatal("fsync of the directory failed but the change reported success")
	}
	durableStep = nil
	if sw, err := ReadSwitch(f.path); err != nil || sw.State != StateFrozen {
		t.Fatalf("after a failed directory sync: %+v %v", sw, err)
	}
	isErr(t, writeMark(ctx, f, OpImport), ErrClosed, "import before sync")
	if err := Sync(ctx, f.connect, f.path); err != nil {
		t.Fatal(err)
	}
	if err := writeMark(ctx, f, OpImport); err != nil {
		t.Fatalf("import after sync: %v", err)
	}
	// A temporary file left by a crash goes with the next change.
	stale := filepath.Join(filepath.Dir(f.path), tempPrefix(f.path)+"crashed")
	if err := os.WriteFile(stale, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	f.hold(true)
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("stale temporary file kept: %v", err)
	}
}

// A check without the lock loses the race: the write commits after the
// change returned. The gate does not.
func TestSwitchNoWriteCommitsAfterChange(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	var stop atomic.Bool
	var wg sync.WaitGroup
	var accepted, refused atomic.Int64
	for range 6 {
		wg.Go(func() {
			for !stop.Load() {
				err := f.svc.write(ctx, OpContent, func(tx pgx.Tx) error {
					if _, err := tx.Exec(ctx, `INSERT INTO kb.operations (user_id, op_id, kind, request_hash) VALUES ($1, $2, 'mark', $3)`,
						f.owner, newUUID(), make([]byte, 32)); err != nil {
						return err
					}
					time.Sleep(time.Duration(rand.IntN(5)) * time.Millisecond)
					return nil
				})
				switch {
				case err == nil:
					accepted.Add(1)
				case errors.Is(err, ErrClosed):
					refused.Add(1)
				default:
					t.Error(err)
					return
				}
			}
		})
	}
	late := 0
	for i := range 20 {
		time.Sleep(10 * time.Millisecond)
		hold := i%2 == 0
		f.hold(hold)
		if hold {
			// Rows only appear by commits: none may appear once the hold
			// returned.
			before := f.count(`SELECT count(*) FROM kb.operations WHERE kind = 'mark'`)
			time.Sleep(20 * time.Millisecond)
			late += f.count(`SELECT count(*) FROM kb.operations WHERE kind = 'mark'`) - before
		}
	}
	stop.Store(true)
	wg.Wait()
	if late != 0 || accepted.Load() == 0 || refused.Load() == 0 {
		t.Fatalf("late commits %d, accepted %d, refused %d", late, accepted.Load(), refused.Load())
	}
}

// Concurrent changes each take the next epoch.
func TestSwitchConcurrentChanges(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	start, err := ReadSwitch(f.path)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	var done atomic.Int64
	for range 6 {
		wg.Go(func() {
			if err := Change(ctx, f.connect, f.path, func(s Switch) (Switch, error) { s.Hold = !s.Hold; return s, nil }); err != nil {
				t.Error(err)
				return
			}
			done.Add(1)
		})
	}
	wg.Wait()
	end, err := ReadSwitch(f.path)
	if err != nil {
		t.Fatal(err)
	}
	if end.Epoch != start.Epoch+done.Load() || done.Load() != 6 {
		t.Fatalf("epoch %d to %d after %d changes", start.Epoch, end.Epoch, done.Load())
	}
	if err := writeMark(ctx, f, OpContent); err != nil {
		t.Fatalf("six toggles end without hold: %v", err)
	}
}
