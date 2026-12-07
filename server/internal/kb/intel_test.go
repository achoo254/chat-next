package kb

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"testing"
	"time"
)

var intelKey = []byte("test session key of 32 bytes ok!")

type fakeIntelPush struct {
	mu    sync.Mutex
	users []int64
	ids   [][]int64
	fail  error
}

func (n *fakeIntelPush) NotifyIntelHot(_ context.Context, userID int64, ids []int64) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.fail != nil {
		return n.fail
	}
	n.users = append(n.users, userID)
	n.ids = append(n.ids, ids)
	return nil
}

func (n *fakeIntelPush) count() int {
	n.mu.Lock()
	defer n.mu.Unlock()
	return len(n.users)
}

// intelOpen is an open knowledge base with the security news set up.
func intelOpen(t *testing.T) (*fixture, *fakeIntelPush) {
	t.Helper()
	f := open(t)
	p := &fakeIntelPush{}
	if err := f.svc.EnableIntel(IntelConfig{SessionKey: intelKey, Notifier: p}); err != nil {
		t.Fatal(err)
	}
	return f, p
}

// intelItem is a valid input; seen is how long before the clock it was last
// seen.
func (f *fixture) intelItem(key, category, trust string, score float64, seen time.Duration) IntelInput {
	at := f.clock.Add(-seen)
	return IntelInput{Key: key, Category: category, Trust: trust, Score: score, Text: "Lỗ hổng mới trong sản phẩm X, nguồn hxxps://vendor[.]example",
		CVEs: []string{"CVE-2026-0001"}, Entities: []string{"Vendor"}, LinkHosts: []string{"vendor.example"}, ChatCount: 1,
		FirstSeenAt: at.Add(-time.Hour), LastSeenAt: at}
}

func (f *fixture) addIntel(owner int64, items ...IntelInput) IntelAdded {
	f.t.Helper()
	res, err := f.svc.AddIntel(context.Background(), Viewer{owner}, items, "")
	if err != nil {
		f.t.Fatal(err)
	}
	return res
}

func TestIntelBandOf(t *testing.T) {
	for _, c := range []struct {
		category, trust string
		score           float64
		want            string
	}{
		{IntelOwn, IntelSourced, 0.59, IntelLow},
		{IntelTrend, IntelSourced, 0, IntelLow},
		{IntelTrend, IntelSourced, 0.6, IntelDigest},
		{IntelTrend, IntelSourced, 0.95, IntelDigest},
		{IntelOwn, IntelUnverified, 0.95, IntelDigest},
		{IntelOwn, IntelSourced, 0.9, IntelHot},
		{IntelOwn, IntelSourced, 0.89, IntelDigest},
		{IntelOwn, IntelSourced, 1, IntelHot},
	} {
		if got := IntelBandOf(c.category, c.trust, c.score); got != c.want {
			t.Errorf("%s %s %v: %q, want %q", c.category, c.trust, c.score, got, c.want)
		}
	}
}

func TestIntelAddBandsAndUpsert(t *testing.T) {
	f, push := intelOpen(t)
	ctx := context.Background()
	me := Viewer{f.owner}
	res := f.addIntel(f.owner,
		f.intelItem("key-below-1", IntelOwn, IntelSourced, 0.59, time.Hour),
		f.intelItem("key-trend-1", IntelTrend, IntelSourced, 0.95, time.Hour),
		f.intelItem("key-unver-1", IntelOwn, IntelUnverified, 0.95, time.Hour),
		f.intelItem("key-hot-001", IntelOwn, IntelSourced, 0.9, time.Hour),
	)
	if res.Kept != 4 || res.Rejected != 0 || res.Hot != 1 {
		t.Fatalf("result %+v", res)
	}
	low, err := f.svc.ListIntel(ctx, me, IntelFilter{Band: IntelLow})
	if err != nil || len(low) != 1 || low[0].Score != 59 {
		t.Fatalf("low %+v %v", low, err)
	}
	items, err := f.svc.ListIntel(ctx, me, IntelFilter{})
	if err != nil || len(items) != 4 {
		t.Fatalf("list %+v %v", items, err)
	}
	bands := map[string]int{}
	for _, it := range items {
		bands[it.Band]++
		if it.Unreadable || !strings.Contains(it.Text, "Lỗ hổng") || (it.Band != IntelLow && it.Score < 90) {
			t.Fatalf("item %+v", it)
		}
	}
	if bands[IntelHot] != 1 || bands[IntelDigest] != 2 || bands[IntelLow] != 1 {
		t.Fatalf("bands %v", bands)
	}
	// The text is sealed at rest.
	if n := f.count(`SELECT count(*) FROM kb.intel_items WHERE position(convert_to('Lỗ hổng', 'UTF8') IN text_sealed) > 0`); n != 0 {
		t.Fatalf("%d plain texts", n)
	}
	if push.count() != 1 || f.count(`SELECT count(*) FROM kb.intel_items WHERE notified_at IS NOT NULL`) != 1 {
		t.Fatalf("pushes %d", push.count())
	}
	// The notifier is told which items are hot.
	if ids := push.ids[0]; len(ids) != 1 || f.count(`SELECT count(*) FROM kb.intel_items WHERE id = $1 AND band = 'hot'`, ids[0]) != 1 {
		t.Fatalf("announced ids %v", ids)
	}

	// The same key again updates the row; an announced hot item is not
	// pushed again.
	again := f.intelItem("key-trend-1", IntelTrend, IntelSourced, 0.7, 0)
	again.ChatCount, again.Text = 3, "Cập nhật"
	if res := f.addIntel(f.owner, again, f.intelItem("key-hot-001", IntelOwn, IntelSourced, 0.92, 0)); res.Kept != 2 || res.Hot != 0 {
		t.Fatalf("again %+v", res)
	}
	if push.count() != 1 {
		t.Fatal("an announced hot item was pushed again")
	}
	if n := f.count(`SELECT count(*) FROM kb.intel_items WHERE owner_id = $1`, f.owner); n != 4 {
		t.Fatalf("%d rows after the upsert", n)
	}
	if n := f.count(`SELECT count(*) FROM kb.intel_items WHERE item_key = 'key-trend-1' AND chat_count = 3 AND score = 70`); n != 1 {
		t.Fatal("the upsert did not update the row")
	}

	// A digest item read, then sent again as hot: unread and pushed again.
	items, _ = f.svc.ListIntel(ctx, me, IntelFilter{Band: IntelDigest, Category: IntelOwn})
	if len(items) != 1 {
		t.Fatalf("own digest %+v", items)
	}
	if err := f.svc.MarkIntelRead(ctx, me, items[0].ID, ""); err != nil {
		t.Fatal(err)
	}
	if res := f.addIntel(f.owner, f.intelItem("key-unver-1", IntelOwn, IntelSourced, 0.95, 0)); res.Hot != 1 {
		t.Fatalf("became hot %+v", res)
	}
	got, err := f.svc.GetIntel(ctx, me, items[0].ID)
	if err != nil || got.Band != IntelHot || got.ReadAt != nil || push.count() != 2 {
		t.Fatalf("became hot: %+v %v, pushes %d", got, err, push.count())
	}

	// The same operation id again answers the first result and writes nothing.
	op := []IntelInput{f.intelItem("key-op-0001", IntelTrend, IntelSourced, 0.7, 0)}
	first, err := f.svc.AddIntel(ctx, me, op, "op-intel-1")
	if err != nil {
		t.Fatal(err)
	}
	op2 := []IntelInput{f.intelItem("key-op-0001", IntelTrend, IntelSourced, 0.7, 0)}
	if replay, err := f.svc.AddIntel(ctx, me, op2, "op-intel-1"); err != nil || replay.Kept != first.Kept {
		t.Fatalf("replay %+v %v", replay, err)
	}
	other := []IntelInput{f.intelItem("key-op-0002", IntelTrend, IntelSourced, 0.7, 0)}
	if _, err := f.svc.AddIntel(ctx, me, other, "op-intel-1"); !errors.Is(err, ErrOpReused) {
		t.Fatalf("op reused: %v", err)
	}
}

func TestIntelValidation(t *testing.T) {
	f, _ := intelOpen(t)
	good := f.intelItem("key-good-01", IntelTrend, IntelSourced, 0.7, 0)
	bad := []func(*IntelInput){
		func(in *IntelInput) { in.Key = "short" },
		func(in *IntelInput) { in.Category = "other" },
		func(in *IntelInput) { in.Trust = "rumour" },
		func(in *IntelInput) { in.Score = 1.2 },
		func(in *IntelInput) { in.Text = "" },
		func(in *IntelInput) { in.Text = strings.Repeat("x", intelTextMaxRunes+1) },
		func(in *IntelInput) { in.CVEs = make([]string, intelCVEsMax+1) },
		func(in *IntelInput) { in.ChatCount = intelChatCountMax + 1 },
		func(in *IntelInput) { in.LastSeenAt = time.Time{} },
	}
	for i, mutate := range bad {
		in := good
		mutate(&in)
		if _, err := f.svc.AddIntel(context.Background(), Viewer{f.owner}, []IntelInput{good, in}, ""); !errors.Is(err, ErrInvalid) {
			t.Fatalf("case %d: %v", i, err)
		}
	}
	if n := f.count(`SELECT count(*) FROM kb.intel_items`); n != 0 {
		t.Fatalf("%d rows after refused batches", n)
	}
	if _, err := f.svc.AddIntel(context.Background(), Viewer{f.owner}, make([]IntelInput, IntelBatchMax+1), ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("too many: %v", err)
	}
	if _, err := f.svc.AddIntel(context.Background(), Viewer{}, []IntelInput{good}, ""); !errors.Is(err, ErrForbidden) {
		t.Fatalf("a guest: %v", err)
	}
	// Without EnableIntel nothing is kept.
	if _, err := f.service().AddIntel(context.Background(), Viewer{f.owner}, []IntelInput{good}, ""); err == nil {
		t.Fatal("kept without a text key")
	}
}

// Another account never sees or changes the owner's items, and is told
// "not found" exactly as for an item that does not exist.
func TestIntelOwnerScope(t *testing.T) {
	f, _ := intelOpen(t)
	ctx := context.Background()
	f.addIntel(f.owner, f.intelItem("key-of-a-01", IntelOwn, IntelSourced, 0.95, 0))
	items, err := f.svc.ListIntel(ctx, Viewer{f.owner}, IntelFilter{})
	if err != nil || len(items) != 1 {
		t.Fatal(items, err)
	}
	id := items[0].ID
	them := Viewer{f.other}
	if list, err := f.svc.ListIntel(ctx, them, IntelFilter{}); err != nil || len(list) != 0 {
		t.Fatalf("other lists %+v %v", list, err)
	}
	for _, x := range []int64{id, id + 1000, 0, -1} {
		if _, err := f.svc.GetIntel(ctx, them, x); !errors.Is(err, ErrNotFound) {
			t.Fatalf("other gets %d: %v", x, err)
		}
		if err := f.svc.MarkIntelRead(ctx, them, x, ""); !errors.Is(err, ErrNotFound) {
			t.Fatalf("other marks %d: %v", x, err)
		}
		if err := f.svc.DeleteIntel(ctx, them, x, ""); !errors.Is(err, ErrNotFound) {
			t.Fatalf("other deletes %d: %v", x, err)
		}
	}
	if n, err := f.svc.MarkAllIntelRead(ctx, them, "", ""); err != nil || n != 0 {
		t.Fatalf("other marks all: %d %v", n, err)
	}
	if n, err := f.svc.CountIntelHot(ctx, Viewer{f.owner}); err != nil || n != 1 {
		t.Fatalf("the owner's item changed: %d %v", n, err)
	}
	f.addIntel(f.other, f.intelItem("key-of-a-01", IntelTrend, IntelSourced, 0.7, 0))
	if n := f.count(`SELECT count(*) FROM kb.intel_items`); n != 2 {
		t.Fatalf("%d rows", n)
	}
}

// The news follows the switch like every part of the knowledge base.
func TestIntelFollowsTheSwitch(t *testing.T) {
	f := newFixture(t)
	f.to(StateLegacy, StateFrozen, StateChatRead)
	if err := f.svc.EnableIntel(IntelConfig{SessionKey: intelKey}); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if _, err := f.svc.AddIntel(ctx, Viewer{f.owner}, []IntelInput{f.intelItem("key-gate-01", IntelTrend, IntelSourced, 0.7, 0)}, ""); !errors.Is(err, ErrClosed) {
		t.Fatalf("write while chat-read: %v", err)
	}
	if _, err := f.svc.ListIntel(ctx, Viewer{f.owner}, IntelFilter{}); err != nil {
		t.Fatalf("read while chat-read: %v", err)
	}
	if err := f.svc.EnableIntel(IntelConfig{SessionKey: []byte("short")}); err == nil {
		t.Fatal("a short key accepted")
	}
}

func TestIntelReadDeleteAndFilters(t *testing.T) {
	f, _ := intelOpen(t)
	ctx := context.Background()
	me := Viewer{f.owner}
	f.addIntel(f.owner,
		f.intelItem("key-hot-001", IntelOwn, IntelSourced, 0.95, 2*24*time.Hour),
		f.intelItem("key-dig-001", IntelTrend, IntelSourced, 0.7, time.Hour),
		f.intelItem("key-dig-002", IntelOwn, IntelUnverified, 0.8, 0),
	)
	list := func(flt IntelFilter) []IntelItem {
		t.Helper()
		items, err := f.svc.ListIntel(ctx, me, flt)
		if err != nil {
			t.Fatal(err)
		}
		return items
	}
	all := list(IntelFilter{})
	if len(all) != 3 || all[0].LastSeenAt.Before(all[1].LastSeenAt) {
		t.Fatalf("order %+v", all)
	}
	if n := len(list(IntelFilter{Band: IntelHot})); n != 1 {
		t.Fatalf("hot %d", n)
	}
	if n := len(list(IntelFilter{Category: IntelTrend})); n != 1 {
		t.Fatalf("trend %d", n)
	}
	day := f.clock.Add(-24 * time.Hour)
	if n := len(list(IntelFilter{Since: &day})); n != 2 {
		t.Fatalf("since %d", n)
	}
	if n := len(list(IntelFilter{Until: &day})); n != 1 {
		t.Fatalf("until %d", n)
	}
	if _, err := f.svc.ListIntel(ctx, me, IntelFilter{Band: "warm"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bad band: %v", err)
	}
	if n, err := f.svc.MarkAllIntelRead(ctx, me, IntelHot, ""); err != nil || n != 1 {
		t.Fatalf("mark hot: %d %v", n, err)
	}
	if n, _ := f.svc.CountIntelHot(ctx, me); n != 0 {
		t.Fatalf("unread hot %d", n)
	}
	unread := list(IntelFilter{UnreadOnly: true})
	if len(unread) != 2 {
		t.Fatalf("unread %d", len(unread))
	}
	if err := f.svc.MarkIntelRead(ctx, me, unread[0].ID, ""); err != nil {
		t.Fatal(err)
	}
	if n, err := f.svc.MarkAllIntelRead(ctx, me, "", ""); err != nil || n != 1 {
		t.Fatalf("mark all: %d %v", n, err)
	}
	if err := f.svc.DeleteIntel(ctx, me, unread[0].ID, "op-del-1"); err != nil {
		t.Fatal(err)
	}
	// Repeated with its operation id it answers as the first time.
	if err := f.svc.DeleteIntel(ctx, me, unread[0].ID, "op-del-1"); err != nil {
		t.Fatalf("delete replayed: %v", err)
	}
	if err := f.svc.DeleteIntel(ctx, me, unread[0].ID, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("delete again: %v", err)
	}
	if n := len(list(IntelFilter{})); n != 2 {
		t.Fatalf("after delete %d", n)
	}
}

func TestIntelPrune(t *testing.T) {
	f, _ := intelOpen(t)
	ctx := context.Background()
	// Items last mentioned more than 30 days ago go on the next write.
	f.addIntel(f.owner, f.intelItem("key-old-001", IntelTrend, IntelSourced, 0.7, 29*24*time.Hour))
	f.clock = f.clock.Add(2 * 24 * time.Hour)
	f.addIntel(f.owner, f.intelItem("key-new-001", IntelTrend, IntelSourced, 0.7, 0))
	if n := f.count(`SELECT count(*) FROM kb.intel_items WHERE item_key = 'key-old-001'`); n != 0 {
		t.Fatal("an item older than 30 days stayed")
	}
	// And without a write, through the housekeeping.
	f.clock = f.clock.Add(31 * 24 * time.Hour)
	if n, err := f.svc.pruneIntel(ctx); err != nil || n != 1 {
		t.Fatalf("prune expired %d %v", n, err)
	}

	// At most IntelCap items: the least recently mentioned go first.
	for i := 0; i < IntelCap/IntelBatchMax+1; i++ {
		batch := make([]IntelInput, 0, IntelBatchMax)
		for j := 0; j < IntelBatchMax; j++ {
			n := i*IntelBatchMax + j
			batch = append(batch, f.intelItem(fmt.Sprintf("key-cap-%04d", n), IntelTrend, IntelSourced, 0.7, time.Duration(10000-n)*time.Second))
		}
		f.addIntel(f.owner, batch...)
	}
	if n := f.count(`SELECT count(*) FROM kb.intel_items WHERE owner_id = $1`, f.owner); n != IntelCap {
		t.Fatalf("%d items, want %d", n, IntelCap)
	}
	if n := f.count(`SELECT count(*) FROM kb.intel_items WHERE item_key IN ('key-cap-0000', 'key-cap-0019')`); n != 0 {
		t.Fatal("the oldest items stayed over the cap")
	}
}

func TestIntelPushFailureLeavesItemsUnannounced(t *testing.T) {
	f, push := intelOpen(t)
	push.fail = errors.New("push down")
	f.addIntel(f.owner, f.intelItem("key-hot-001", IntelOwn, IntelSourced, 0.95, 0))
	if n := f.count(`SELECT count(*) FROM kb.intel_items WHERE notified_at IS NULL`); n != 1 {
		t.Fatal("marked announced though the push failed")
	}
	push.fail = nil
	if res := f.addIntel(f.owner, f.intelItem("key-hot-001", IntelOwn, IntelSourced, 0.95, 0)); res.Hot != 1 || push.count() != 1 {
		t.Fatalf("retry %+v, pushes %d", res, push.count())
	}
}

// memSink keeps the text entries of an export.
type memSink struct{ texts map[string]*bytes.Buffer }

func (m *memSink) Text(name string) (io.Writer, error) {
	b := &bytes.Buffer{}
	m.texts[name] = b
	return b, nil
}

func (m *memSink) File(string, int64) (io.Writer, bool, error) { return nil, false, nil }

func TestIntelDeleteAccountAndExport(t *testing.T) {
	f, _ := intelOpen(t)
	ctx := context.Background()
	f.addIntel(f.gone, f.intelItem("key-of-g-01", IntelOwn, IntelSourced, 0.95, 0))
	f.addIntel(f.other, f.intelItem("key-of-o-01", IntelTrend, IntelSourced, 0.7, 0))

	sink := &memSink{texts: map[string]*bytes.Buffer{}}
	if err := f.svc.ExportAccount(ctx, f.gone, sink); err != nil {
		t.Fatal(err)
	}
	var exported []map[string]any
	if err := json.Unmarshal(sink.texts["kb/intel.json"].Bytes(), &exported); err != nil || len(exported) != 1 ||
		!strings.Contains(exported[0]["text"].(string), "Lỗ hổng") || exported[0]["unreadable"] != nil {
		t.Fatalf("kb/intel.json %s %v", sink.texts["kb/intel.json"], err)
	}
	if strings.Contains(sink.texts["kb/intel.json"].String(), "key-of-g-01") {
		t.Fatal("the export holds the machine's key")
	}

	f.deleteAccount(f.gone)
	if _, err := f.svc.DeleteAccount(ctx, f.gone); err != nil {
		t.Fatal(err)
	}
	if n := f.count(`SELECT count(*) FROM kb.intel_items WHERE owner_id = $1`, f.gone); n != 0 {
		t.Fatalf("%d items of a deleted account left", n)
	}
	if n := f.count(`SELECT count(*) FROM kb.intel_items WHERE owner_id = $1`, f.other); n != 1 {
		t.Fatalf("another account's items: %d", n)
	}
}

func TestIntelResealTexts(t *testing.T) {
	f, _ := intelOpen(t)
	ctx := context.Background()
	f.addIntel(f.owner, f.intelItem("key-of-a-01", IntelOwn, IntelSourced, 0.95, 0))
	newKey := []byte("another session key of 32 bytes!")
	n, err := ResealIntelTexts(ctx, f.st.Pool(), newKey, intelKey)
	if err != nil || n.Resealed != 1 || n.Unreadable != 0 {
		t.Fatalf("reseal %+v %v", n, err)
	}
	rotated := f.service()
	if err := rotated.EnableIntel(IntelConfig{SessionKey: newKey}); err != nil {
		t.Fatal(err)
	}
	items, err := rotated.ListIntel(ctx, Viewer{f.owner}, IntelFilter{})
	if err != nil || len(items) != 1 || items[0].Unreadable {
		t.Fatalf("after reseal %+v %v", items, err)
	}
	// The old key alone no longer opens it: shown without text, not failed.
	items, err = f.svc.ListIntel(ctx, Viewer{f.owner}, IntelFilter{})
	if err != nil || len(items) != 1 || !items[0].Unreadable || items[0].Text != "" {
		t.Fatalf("with the old key %+v %v", items, err)
	}
}
