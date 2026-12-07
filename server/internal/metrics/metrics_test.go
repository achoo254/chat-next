package metrics

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	"app.local/server/internal/store"
	"app.local/server/internal/store/testdb"
	"github.com/jackc/pgx/v5"
)

const tenant = "primary"

func TestMain(m *testing.M) {
	os.Exit(testdb.Main(m))
}

type fixture struct {
	t       *testing.T
	st      *store.Store
	svc     *Service
	a, b, c int64 // a and b are allowed; c is not
	ctx     context.Context
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	ctx := context.Background()
	st := testdb.Open(t)
	if err := st.EnsureTenant(ctx, tenant, "hoandat.com", "hoandat.com"); err != nil {
		t.Fatal(err)
	}
	user := func(sub string) int64 {
		u, err := st.UpsertIdPUser(ctx, tenant, store.IdPProfile{Sub: "acc_" + sub, PreferredUsername: sub, Name: sub})
		if err != nil {
			t.Fatal(err)
		}
		return u.ID
	}
	f := &fixture{t: t, st: st, ctx: ctx, a: user("alpha"), b: user("bravo"), c: user("charlie")}
	svc, err := New(st.Pool(), Config{Owners: []int64{f.a, f.b}})
	if err != nil {
		t.Fatal(err)
	}
	f.svc = svc
	return f
}

func (f *fixture) count(sql string, args ...any) int {
	f.t.Helper()
	var n int
	if err := f.st.Pool().QueryRow(f.ctx, sql, args...).Scan(&n); err != nil {
		f.t.Fatal(err)
	}
	return n
}

func TestBoardLifecycle(t *testing.T) {
	f := newFixture(t)
	b, err := f.svc.CreateBoard(f.ctx, f.a, "  Weekly revenue  ", "")
	if err != nil {
		t.Fatal(err)
	}
	if b.ID <= 0 || b.Name != "Weekly revenue" || b.Paused || b.CreatedAt.IsZero() {
		t.Fatalf("created %+v", b)
	}
	renamed, err := f.svc.RenameBoard(f.ctx, f.a, b.ID, "Revenue")
	if err != nil || renamed.Name != "Revenue" || renamed.ID != b.ID {
		t.Fatalf("rename: %+v %v", renamed, err)
	}
	list, err := f.svc.ListBoards(f.ctx, f.a)
	if err != nil || len(list) != 1 || list[0].Name != "Revenue" {
		t.Fatalf("list: %+v %v", list, err)
	}
	sources, err := f.svc.ListSources(f.ctx, f.a, b.ID)
	if err != nil || len(sources) != 0 {
		t.Fatalf("sources: %+v %v", sources, err)
	}
	ms, err := f.svc.ListMetrics(f.ctx, f.a, b.ID)
	if err != nil || len(ms) != 0 {
		t.Fatalf("metrics: %+v %v", ms, err)
	}

	// Deleting cascades to everything below the board.
	var src, metric int64
	if err := f.st.Pool().QueryRow(f.ctx, `INSERT INTO metrics.sources (board_id, kind, name, chat_id) VALUES ($1, 'chat', 'Report group', 1) RETURNING id`, b.ID).Scan(&src); err != nil {
		t.Fatal(err)
	}
	if err := f.st.Pool().QueryRow(f.ctx, `INSERT INTO metrics.metrics (board_id, name, period) VALUES ($1, 'Revenue', 'week') RETURNING id`, b.ID).Scan(&metric); err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.Pool().Exec(f.ctx, `INSERT INTO metrics.points (metric_id, source_id, period_start, value, manual) VALUES ($1, $2, '2026-11-30', 123.5, true)`, metric, src); err != nil {
		t.Fatal(err)
	}
	sources, err = f.svc.ListSources(f.ctx, f.a, b.ID)
	if err != nil || len(sources) != 1 || sources[0].Kind != "chat" || sources[0].Status != "ok" {
		t.Fatalf("sources after insert: %+v %v", sources, err)
	}
	if err := f.svc.DeleteBoard(f.ctx, f.a, b.ID); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT (SELECT count(*) FROM metrics.sources) + (SELECT count(*) FROM metrics.metrics) + (SELECT count(*) FROM metrics.points)`); n != 0 {
		t.Fatalf("%d rows left below a deleted board", n)
	}
	if err := f.svc.DeleteBoard(f.ctx, f.a, b.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("delete again: %v", err)
	}
}

// Account B never sees or changes account A's boards, and is told "not
// found" exactly as for a board that does not exist.
func TestOwnerScope(t *testing.T) {
	f := newFixture(t)
	a, err := f.svc.CreateBoard(f.ctx, f.a, "Board of A", "")
	if err != nil {
		t.Fatal(err)
	}
	if list, err := f.svc.ListBoards(f.ctx, f.b); err != nil || len(list) != 0 {
		t.Fatalf("B lists %+v %v", list, err)
	}
	for _, id := range []int64{a.ID, a.ID + 1000, 0, -1} {
		if _, err := f.svc.RenameBoard(f.ctx, f.b, id, "Taken"); !errors.Is(err, ErrNotFound) {
			t.Fatalf("B renames %d: %v", id, err)
		}
		if err := f.svc.DeleteBoard(f.ctx, f.b, id); !errors.Is(err, ErrNotFound) {
			t.Fatalf("B deletes %d: %v", id, err)
		}
		if _, err := f.svc.ListSources(f.ctx, f.b, id); !errors.Is(err, ErrNotFound) {
			t.Fatalf("B lists sources of %d: %v", id, err)
		}
		if _, err := f.svc.ListMetrics(f.ctx, f.b, id); !errors.Is(err, ErrNotFound) {
			t.Fatalf("B lists metrics of %d: %v", id, err)
		}
	}
	list, err := f.svc.ListBoards(f.ctx, f.a)
	if err != nil || len(list) != 1 || list[0].Name != "Board of A" {
		t.Fatalf("A's board changed: %+v %v", list, err)
	}
}

func TestGate(t *testing.T) {
	f := newFixture(t)
	if _, err := f.svc.ListBoards(f.ctx, f.c); !errors.Is(err, ErrDisabled) {
		t.Fatalf("not allowed: %v", err)
	}
	if _, err := f.svc.CreateBoard(f.ctx, f.c, "x", ""); !errors.Is(err, ErrDisabled) {
		t.Fatalf("not allowed create: %v", err)
	}
	var off *Service
	if off.Enabled(f.a) {
		t.Fatal("a nil service lets someone in")
	}
	empty, err := New(f.st.Pool(), Config{})
	if err != nil {
		t.Fatal(err)
	}
	if empty.Enabled(f.a) {
		t.Fatal("an empty owner list lets someone in")
	}
	if _, err := New(f.st.Pool(), Config{Owners: []int64{0}}); err == nil {
		t.Fatal("owner id 0 accepted")
	}
	if _, err := New(nil, Config{}); err == nil {
		t.Fatal("no pool accepted")
	}
}

func TestValidationAndLimit(t *testing.T) {
	f := newFixture(t)
	for _, name := range []string{"", "   ", strings.Repeat("x", MaxNameRunes+1), "line\nbreak", "\xff"} {
		if _, err := f.svc.CreateBoard(f.ctx, f.a, name, ""); !errors.Is(err, ErrInvalid) {
			t.Fatalf("name %q: %v", name, err)
		}
	}
	if _, err := f.svc.CreateBoard(f.ctx, f.a, strings.Repeat("đ", MaxNameRunes), ""); err != nil {
		t.Fatalf("longest name: %v", err)
	}
	for i := 1; i < MaxBoards; i++ {
		if _, err := f.svc.CreateBoard(f.ctx, f.a, "Board", ""); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.svc.CreateBoard(f.ctx, f.a, "One too many", ""); !errors.Is(err, ErrLimit) {
		t.Fatalf("over the limit: %v", err)
	}
	if _, err := f.svc.CreateBoard(f.ctx, f.b, "B is not limited by A", ""); err != nil {
		t.Fatal(err)
	}
}

func TestOperationIDs(t *testing.T) {
	f := newFixture(t)
	first, err := f.svc.CreateBoard(f.ctx, f.a, "Revenue", "op-1")
	if err != nil {
		t.Fatal(err)
	}
	again, err := f.svc.CreateBoard(f.ctx, f.a, "Revenue", "op-1")
	if err != nil || again.ID != first.ID {
		t.Fatalf("same op again: %+v %v", again, err)
	}
	if _, err := f.svc.CreateBoard(f.ctx, f.a, "Costs", "op-1"); !errors.Is(err, ErrOpReused) {
		t.Fatalf("op reused: %v", err)
	}
	// Operation ids are per owner.
	other, err := f.svc.CreateBoard(f.ctx, f.b, "Revenue", "op-1")
	if err != nil || other.ID == first.ID {
		t.Fatalf("B with A's op id: %+v %v", other, err)
	}
	if _, err := f.svc.CreateBoard(f.ctx, f.a, "Revenue", "bad op id"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bad op id: %v", err)
	}
	if n := f.count(`SELECT count(*) FROM metrics.boards WHERE owner_id = $1`, f.a); n != 1 {
		t.Fatalf("A has %d boards", n)
	}
}

func TestEraseOwner(t *testing.T) {
	f := newFixture(t)
	if _, err := f.svc.CreateBoard(f.ctx, f.a, "A", "op-a"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.CreateBoard(f.ctx, f.b, "B", ""); err != nil {
		t.Fatal(err)
	}
	if err := pgx.BeginFunc(f.ctx, f.st.Pool(), func(tx pgx.Tx) error { return EraseOwner(f.ctx, tx, f.a) }); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT count(*) FROM metrics.boards WHERE owner_id = $1`, f.a) + f.count(`SELECT count(*) FROM metrics.operations WHERE owner_id = $1`, f.a); n != 0 {
		t.Fatalf("%d rows of A left", n)
	}
	if n := f.count(`SELECT count(*) FROM metrics.boards WHERE owner_id = $1`, f.b); n != 1 {
		t.Fatalf("B's boards: %d", n)
	}
}
