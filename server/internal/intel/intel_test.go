package intel

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"app.local/server/internal/push"
	"app.local/server/internal/store"
	"app.local/server/internal/store/testdb"
	"github.com/jackc/pgx/v5"
)

const tenant = "primary"

var sessionKey = []byte("test session key of 32 bytes ok!")

func TestMain(m *testing.M) {
	os.Exit(testdb.Main(m))
}

type fakeNotifier struct {
	mu    sync.Mutex
	users []int64
	fail  error
}

func (n *fakeNotifier) NotifyIntelHot(_ context.Context, userID int64, _ push.IntelHotNotice) (int, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.fail != nil {
		return 0, n.fail
	}
	n.users = append(n.users, userID)
	return 1, nil
}

func (n *fakeNotifier) count() int {
	n.mu.Lock()
	defer n.mu.Unlock()
	return len(n.users)
}

type fixture struct {
	t       *testing.T
	st      *store.Store
	svc     *Service
	push    *fakeNotifier
	a, b, c int64 // a and b are allowed; c is not
	ctx     context.Context
	now     time.Time
}

func quietLogger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func newFixture(t *testing.T) *fixture {
	t.Helper()
	ctx := context.Background()
	st := testdb.Open(t)
	if err := st.EnsureTenant(ctx, tenant, "chat.example.test", "example.test"); err != nil {
		t.Fatal(err)
	}
	user := func(sub string) int64 {
		u, err := st.UpsertIdPUser(ctx, tenant, store.IdPProfile{Sub: "acc_" + sub, PreferredUsername: sub, Name: sub})
		if err != nil {
			t.Fatal(err)
		}
		return u.ID
	}
	f := &fixture{t: t, st: st, ctx: ctx, a: user("alpha"), b: user("bravo"), c: user("charlie"), push: &fakeNotifier{},
		now: time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)}
	svc, err := New(st.Pool(), Config{Owners: []int64{f.a, f.b}, SessionKey: sessionKey}, quietLogger())
	if err != nil {
		t.Fatal(err)
	}
	svc.now = func() time.Time { return f.now }
	svc.SetHotNotifier(f.push)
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

// item is a valid input; seen is how long before f.now it was last seen.
func (f *fixture) item(key, category, trust string, score float64, seen time.Duration) ItemInput {
	at := f.now.Add(-seen)
	return ItemInput{Key: key, Category: category, Trust: trust, Score: score, Text: "Lỗ hổng mới trong sản phẩm X, nguồn hxxps://vendor[.]example",
		CVEs: []string{"CVE-2026-0001"}, Entities: []string{"Vendor"}, LinkHosts: []string{"vendor.example"}, ChatCount: 1,
		FirstSeenAt: at.Add(-time.Hour), LastSeenAt: at}
}

func (f *fixture) add(owner int64, items ...ItemInput) AddResult {
	f.t.Helper()
	res, err := f.svc.AddItems(f.ctx, owner, items)
	if err != nil {
		f.t.Fatal(err)
	}
	return res
}

func TestBandOf(t *testing.T) {
	for _, c := range []struct {
		category, trust string
		score           float64
		want            string
	}{
		{CategoryOwn, TrustSourced, 0.59, ""},
		{CategoryTrend, TrustSourced, 0.59, ""},
		{CategoryTrend, TrustSourced, 0.6, BandDigest},
		{CategoryTrend, TrustSourced, 0.95, BandDigest},
		{CategoryOwn, TrustUnproven, 0.95, BandDigest},
		{CategoryOwn, TrustSourced, 0.9, BandHot},
		{CategoryOwn, TrustSourced, 0.89, BandDigest},
		{CategoryOwn, TrustSourced, 1, BandHot},
	} {
		if got := BandOf(c.category, c.trust, c.score); got != c.want {
			t.Errorf("%s %s %v: %q, want %q", c.category, c.trust, c.score, got, c.want)
		}
	}
}

func TestAddItemsBandsAndUpsert(t *testing.T) {
	f := newFixture(t)
	res := f.add(f.a,
		f.item("key-below-1", CategoryOwn, TrustSourced, 0.59, time.Hour),
		f.item("key-trend-1", CategoryTrend, TrustSourced, 0.95, time.Hour),
		f.item("key-unver-1", CategoryOwn, TrustUnproven, 0.95, time.Hour),
		f.item("key-hot-001", CategoryOwn, TrustSourced, 0.9, time.Hour),
	)
	if res != (AddResult{Kept: 3, Rejected: 1, Hot: 1}) {
		t.Fatalf("result %+v", res)
	}
	items, err := f.svc.List(f.ctx, f.a, Filter{})
	if err != nil || len(items) != 3 {
		t.Fatalf("list %+v %v", items, err)
	}
	bands := map[string]int{}
	for _, it := range items {
		bands[it.Band]++
		if it.Unreadable || !strings.Contains(it.Text, "Lỗ hổng") || it.Score < 90 {
			t.Fatalf("item %+v", it)
		}
	}
	if bands[BandHot] != 1 || bands[BandDigest] != 2 {
		t.Fatalf("bands %v", bands)
	}
	// The text is sealed at rest.
	if n := f.count(`SELECT count(*) FROM intel.items WHERE position(convert_to('Lỗ hổng', 'UTF8') IN text_sealed) > 0`); n != 0 {
		t.Fatalf("%d plain texts", n)
	}
	// One push for the hot item.
	if f.push.count() != 1 || f.count(`SELECT count(*) FROM intel.items WHERE notified_at IS NOT NULL`) != 1 {
		t.Fatalf("pushes %d", f.push.count())
	}

	// The same key again updates the row: most groups, new score; an
	// announced hot item is not pushed again.
	again := f.item("key-trend-1", CategoryTrend, TrustSourced, 0.7, 0)
	again.ChatCount, again.Text = 3, "Cập nhật"
	if res := f.add(f.a, again, f.item("key-hot-001", CategoryOwn, TrustSourced, 0.92, 0)); res != (AddResult{Kept: 2}) {
		t.Fatalf("again %+v", res)
	}
	if f.push.count() != 1 {
		t.Fatal("an announced hot item was pushed again")
	}
	if n := f.count(`SELECT count(*) FROM intel.items WHERE owner_id = $1`, f.a); n != 3 {
		t.Fatalf("%d rows after the upsert", n)
	}
	if n := f.count(`SELECT count(*) FROM intel.items WHERE item_key = 'key-trend-1' AND chat_count = 3 AND score = 70`); n != 1 {
		t.Fatal("the upsert did not update the row")
	}

	// A digest item read, then sent again as hot: unread and pushed again.
	items, _ = f.svc.List(f.ctx, f.a, Filter{Band: BandDigest, Category: CategoryOwn})
	if len(items) != 1 {
		t.Fatalf("own digest %+v", items)
	}
	if err := f.svc.MarkRead(f.ctx, f.a, items[0].ID); err != nil {
		t.Fatal(err)
	}
	if res := f.add(f.a, f.item("key-unver-1", CategoryOwn, TrustSourced, 0.95, 0)); res.Hot != 1 {
		t.Fatalf("became hot %+v", res)
	}
	got, err := f.svc.Get(f.ctx, f.a, items[0].ID)
	if err != nil || got.Band != BandHot || got.ReadAt != nil || f.push.count() != 2 {
		t.Fatalf("became hot: %+v %v, pushes %d", got, err, f.push.count())
	}
}

func TestAddItemsValidation(t *testing.T) {
	f := newFixture(t)
	good := f.item("key-good-01", CategoryTrend, TrustSourced, 0.7, 0)
	bad := []func(*ItemInput){
		func(in *ItemInput) { in.Key = "short" },
		func(in *ItemInput) { in.Category = "other" },
		func(in *ItemInput) { in.Trust = "rumour" },
		func(in *ItemInput) { in.Score = 1.2 },
		func(in *ItemInput) { in.Text = "" },
		func(in *ItemInput) { in.Text = strings.Repeat("x", textMaxRunes+1) },
		func(in *ItemInput) { in.CVEs = make([]string, cvesMax+1) },
		func(in *ItemInput) { in.ChatCount = chatCountMax + 1 },
		func(in *ItemInput) { in.LastSeenAt = time.Time{} },
	}
	for i, mutate := range bad {
		in := good
		mutate(&in)
		if _, err := f.svc.AddItems(f.ctx, f.a, []ItemInput{good, in}); !errors.Is(err, ErrInvalid) {
			t.Fatalf("case %d: %v", i, err)
		}
	}
	// The whole batch is refused: nothing was written.
	if n := f.count(`SELECT count(*) FROM intel.items`); n != 0 {
		t.Fatalf("%d rows after refused batches", n)
	}
	if _, err := f.svc.AddItems(f.ctx, f.a, make([]ItemInput, BatchMax+1)); !errors.Is(err, ErrInvalid) {
		t.Fatalf("too many: %v", err)
	}
	if _, err := f.svc.AddItems(f.ctx, f.a, nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("none: %v", err)
	}
}

// Account B never sees or changes account A's items, and is told "not
// found" exactly as for an item that does not exist.
func TestOwnerScope(t *testing.T) {
	f := newFixture(t)
	f.add(f.a, f.item("key-of-a-01", CategoryOwn, TrustSourced, 0.95, 0))
	items, err := f.svc.List(f.ctx, f.a, Filter{})
	if err != nil || len(items) != 1 {
		t.Fatal(items, err)
	}
	id := items[0].ID
	if list, err := f.svc.List(f.ctx, f.b, Filter{}); err != nil || len(list) != 0 {
		t.Fatalf("B lists %+v %v", list, err)
	}
	for _, x := range []int64{id, id + 1000, 0, -1} {
		if _, err := f.svc.Get(f.ctx, f.b, x); !errors.Is(err, ErrNotFound) {
			t.Fatalf("B gets %d: %v", x, err)
		}
		if err := f.svc.MarkRead(f.ctx, f.b, x); !errors.Is(err, ErrNotFound) {
			t.Fatalf("B marks %d: %v", x, err)
		}
		if err := f.svc.Delete(f.ctx, f.b, x); !errors.Is(err, ErrNotFound) {
			t.Fatalf("B deletes %d: %v", x, err)
		}
	}
	if n, err := f.svc.MarkAllRead(f.ctx, f.b, ""); err != nil || n != 0 {
		t.Fatalf("B marks all: %d %v", n, err)
	}
	if n, err := f.svc.UnreadHotCount(f.ctx, f.a); err != nil || n != 1 {
		t.Fatalf("A's item changed: %d %v", n, err)
	}
	// The same key for B is B's own item.
	f.add(f.b, f.item("key-of-a-01", CategoryTrend, TrustSourced, 0.7, 0))
	if n := f.count(`SELECT count(*) FROM intel.items`); n != 2 {
		t.Fatalf("%d rows", n)
	}
}

func TestGate(t *testing.T) {
	f := newFixture(t)
	if _, err := f.svc.AddItems(f.ctx, f.c, []ItemInput{f.item("key-gate-01", CategoryTrend, TrustSourced, 0.7, 0)}); !errors.Is(err, ErrDisabled) {
		t.Fatalf("not allowed add: %v", err)
	}
	if _, err := f.svc.List(f.ctx, f.c, Filter{}); !errors.Is(err, ErrDisabled) {
		t.Fatalf("not allowed list: %v", err)
	}
	if _, err := f.svc.UnreadHotCount(f.ctx, f.c); !errors.Is(err, ErrDisabled) {
		t.Fatalf("not allowed count: %v", err)
	}
	var off *Service
	if off.Enabled(f.a) {
		t.Fatal("a nil service lets someone in")
	}
	empty, err := New(f.st.Pool(), Config{SessionKey: sessionKey}, quietLogger())
	if err != nil || empty.Enabled(f.a) {
		t.Fatalf("an empty owner list lets someone in (%v)", err)
	}
	if _, err := New(f.st.Pool(), Config{Owners: []int64{0}, SessionKey: sessionKey}, quietLogger()); err == nil {
		t.Fatal("owner id 0 accepted")
	}
	if _, err := New(f.st.Pool(), Config{SessionKey: []byte("short")}, quietLogger()); err == nil {
		t.Fatal("a short key accepted")
	}
	if _, err := New(nil, Config{SessionKey: sessionKey}, quietLogger()); err == nil {
		t.Fatal("no pool accepted")
	}
}

func TestReadDeleteAndFilters(t *testing.T) {
	f := newFixture(t)
	f.add(f.a,
		f.item("key-hot-001", CategoryOwn, TrustSourced, 0.95, 2*24*time.Hour),
		f.item("key-dig-001", CategoryTrend, TrustSourced, 0.7, time.Hour),
		f.item("key-dig-002", CategoryOwn, TrustUnproven, 0.8, 0),
	)
	list := func(flt Filter) []Item {
		t.Helper()
		items, err := f.svc.List(f.ctx, f.a, flt)
		if err != nil {
			t.Fatal(err)
		}
		return items
	}
	all := list(Filter{})
	if len(all) != 3 || all[0].LastSeenAt.Before(all[1].LastSeenAt) {
		t.Fatalf("order %+v", all)
	}
	if n := len(list(Filter{Band: BandHot})); n != 1 {
		t.Fatalf("hot %d", n)
	}
	if n := len(list(Filter{Category: CategoryTrend})); n != 1 {
		t.Fatalf("trend %d", n)
	}
	day := f.now.Add(-24 * time.Hour)
	if n := len(list(Filter{Since: &day})); n != 2 {
		t.Fatalf("since %d", n)
	}
	if n := len(list(Filter{Until: &day})); n != 1 {
		t.Fatalf("until %d", n)
	}
	if _, err := f.svc.List(f.ctx, f.a, Filter{Band: "warm"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bad band: %v", err)
	}
	// The banner marks the hot ones read, then one, then all.
	if n, err := f.svc.MarkAllRead(f.ctx, f.a, BandHot); err != nil || n != 1 {
		t.Fatalf("mark hot: %d %v", n, err)
	}
	if n, _ := f.svc.UnreadHotCount(f.ctx, f.a); n != 0 {
		t.Fatalf("unread hot %d", n)
	}
	unread := list(Filter{UnreadOnly: true})
	if len(unread) != 2 {
		t.Fatalf("unread %d", len(unread))
	}
	if err := f.svc.MarkRead(f.ctx, f.a, unread[0].ID); err != nil {
		t.Fatal(err)
	}
	if n, err := f.svc.MarkAllRead(f.ctx, f.a, ""); err != nil || n != 1 {
		t.Fatalf("mark all: %d %v", n, err)
	}
	if err := f.svc.Delete(f.ctx, f.a, unread[0].ID); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.Delete(f.ctx, f.a, unread[0].ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("delete again: %v", err)
	}
	if n := len(list(Filter{})); n != 2 {
		t.Fatalf("after delete %d", n)
	}
}

func TestPrune(t *testing.T) {
	f := newFixture(t)
	// Items last mentioned more than 30 days ago go on the next write.
	f.add(f.a, f.item("key-old-001", CategoryTrend, TrustSourced, 0.7, 29*24*time.Hour))
	f.now = f.now.Add(2 * 24 * time.Hour)
	f.add(f.a, f.item("key-new-001", CategoryTrend, TrustSourced, 0.7, 0))
	if n := f.count(`SELECT count(*) FROM intel.items WHERE item_key = 'key-old-001'`); n != 0 {
		t.Fatal("an item older than 30 days stayed")
	}
	// And without a write, through the hourly prune.
	f.now = f.now.Add(31 * 24 * time.Hour)
	if n, err := f.svc.PruneExpired(f.ctx); err != nil || n != 1 {
		t.Fatalf("prune expired %d %v", n, err)
	}

	// At most Cap items: the least recently mentioned go first.
	for i := 0; i < Cap/BatchMax+1; i++ {
		batch := make([]ItemInput, 0, BatchMax)
		for j := 0; j < BatchMax; j++ {
			n := i*BatchMax + j
			batch = append(batch, f.item(fmt.Sprintf("key-cap-%04d", n), CategoryTrend, TrustSourced, 0.7, time.Duration(10000-n)*time.Second))
		}
		f.add(f.a, batch...)
	}
	if n := f.count(`SELECT count(*) FROM intel.items WHERE owner_id = $1`, f.a); n != Cap {
		t.Fatalf("%d items, want %d", n, Cap)
	}
	if n := f.count(`SELECT count(*) FROM intel.items WHERE item_key IN ('key-cap-0000', 'key-cap-0019')`); n != 0 {
		t.Fatal("the oldest items stayed over the cap")
	}
}

func TestPushFailureLeavesItemsUnannounced(t *testing.T) {
	f := newFixture(t)
	f.push.fail = errors.New("push down")
	f.add(f.a, f.item("key-hot-001", CategoryOwn, TrustSourced, 0.95, 0))
	if n := f.count(`SELECT count(*) FROM intel.items WHERE notified_at IS NULL`); n != 1 {
		t.Fatal("marked announced though the push failed")
	}
	f.push.fail = nil
	if res := f.add(f.a, f.item("key-hot-001", CategoryOwn, TrustSourced, 0.95, 0)); res.Hot != 1 || f.push.count() != 1 {
		t.Fatalf("retry %+v, pushes %d", res, f.push.count())
	}
}

func TestEraseOwnerAndExport(t *testing.T) {
	f := newFixture(t)
	f.add(f.a, f.item("key-of-a-01", CategoryOwn, TrustSourced, 0.95, 0))
	f.add(f.b, f.item("key-of-b-01", CategoryTrend, TrustSourced, 0.7, 0))
	box, err := NewTextBox(sessionKey, nil)
	if err != nil {
		t.Fatal(err)
	}
	var exported []ExportedItem
	if err := pgx.BeginFunc(f.ctx, f.st.Pool(), func(tx pgx.Tx) error {
		exported, err = ExportOwner(f.ctx, tx, f.a, box)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if len(exported) != 1 || exported[0].Key != "key-of-a-01" || !strings.Contains(exported[0].Text, "Lỗ hổng") || exported[0].Unreadable {
		t.Fatalf("export %+v", exported)
	}
	if err := pgx.BeginFunc(f.ctx, f.st.Pool(), func(tx pgx.Tx) error { return EraseOwner(f.ctx, tx, f.a) }); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT count(*) FROM intel.items WHERE owner_id = $1`, f.a); n != 0 {
		t.Fatalf("%d rows of A left", n)
	}
	if n := f.count(`SELECT count(*) FROM intel.items WHERE owner_id = $1`, f.b); n != 1 {
		t.Fatalf("B's items: %d", n)
	}
}

func TestResealTexts(t *testing.T) {
	f := newFixture(t)
	f.add(f.a, f.item("key-of-a-01", CategoryOwn, TrustSourced, 0.95, 0))
	newKey := []byte("another session key of 32 bytes!")
	n, err := ResealTexts(f.ctx, f.st.Pool(), newKey, sessionKey)
	if err != nil || n.Resealed != 1 || n.Unreadable != 0 {
		t.Fatalf("reseal %+v %v", n, err)
	}
	rotated, err := New(f.st.Pool(), Config{Owners: []int64{f.a}, SessionKey: newKey}, quietLogger())
	if err != nil {
		t.Fatal(err)
	}
	items, err := rotated.List(f.ctx, f.a, Filter{})
	if err != nil || len(items) != 1 || items[0].Unreadable {
		t.Fatalf("after reseal %+v %v", items, err)
	}
	// The old key alone no longer opens it: shown without text, not failed.
	items, err = f.svc.List(f.ctx, f.a, Filter{})
	if err != nil || len(items) != 1 || !items[0].Unreadable || items[0].Text != "" {
		t.Fatalf("with the old key %+v %v", items, err)
	}
}
