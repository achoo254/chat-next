package kb

import (
	"context"
	"slices"
	"sync"
	"testing"
)

type fakeArchNotifier struct {
	mu   sync.Mutex
	seen []ArchSource
}

func (n *fakeArchNotifier) NotifyArchSourceAdded(_ context.Context, _ int64, src ArchSource) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.seen = append(n.seen, src)
	return nil
}

// The Advisor's approval of a candidate is told to the owner, with the
// source's title and reason; other decisions and the owner's own are not.
func TestArchNotifierOnAdvisorApproval(t *testing.T) {
	f, pc, _ := archOpen(t)
	n := &fakeArchNotifier{}
	if err := f.svc.EnableArch(ArchConfig{SessionKey: intelKey, Notifier: n}); err != nil {
		t.Fatal(err)
	}
	f.archCandidates(pc, "approved_one", "rejected_one")
	f.archDecide(pc, f.archSource(f.owner, "approved_one").ID, ArchApprove)
	f.archDecide(pc, f.archSource(f.owner, "rejected_one").ID, ArchReject)
	if len(n.seen) != 1 || n.seen[0].Ref != "approved_one" || n.seen[0].State != ArchTrial || n.seen[0].DecisionReason != "lý do" {
		t.Fatalf("told %+v", n.seen)
	}
	// The owner's own addition is not told back.
	if _, err := f.svc.AddArchSource(context.Background(), Viewer{f.owner}, ArchSourceInput{Kind: ArchKindTelegram, Ref: "mine_one"}, ""); err != nil {
		t.Fatal(err)
	}
	if len(n.seen) != 1 {
		t.Fatalf("told %d", len(n.seen))
	}
}

// GetArchItem reads one item of its owner only; the news owners are those
// holding items, and IsNewsOwner also counts sources.
func TestGetArchItemAndNewsOwners(t *testing.T) {
	ctx := context.Background()
	f, pc, _ := archOpen(t)
	ids := f.archTrialSources(pc, "src_one")
	if _, err := f.svc.AddArchItems(ctx, Viewer{f.owner}, pc, []ArchItemInput{archItem("arch-key-0001", ids[0], "")}, ""); err != nil {
		t.Fatal(err)
	}
	items, err := f.svc.ListArchItems(ctx, Viewer{f.owner}, ArchItemFilter{})
	if err != nil || len(items) != 1 {
		t.Fatalf("items %v %v", items, err)
	}
	got, err := f.svc.GetArchItem(ctx, Viewer{f.owner}, items[0].ID)
	if err != nil || got.Title != "Code mode" || got.PrimaryURL == "" || !slices.Equal(got.SourceIDs, ids) {
		t.Fatalf("get %+v %v", got, err)
	}
	_, err = f.svc.GetArchItem(ctx, Viewer{f.other}, items[0].ID)
	isErr(t, err, ErrNotFound, "another owner's item")

	owners, err := f.svc.NewsOwners(ctx)
	if err != nil || !slices.Equal(owners, []int64{f.owner}) {
		t.Fatalf("owners %v %v", owners, err)
	}
	for _, c := range []struct {
		user int64
		want bool
	}{{f.owner, true}, {f.other, false}} {
		if ok, err := f.svc.IsNewsOwner(ctx, Viewer{c.user}); err != nil || ok != c.want {
			t.Fatalf("news owner %d = %v %v", c.user, ok, err)
		}
	}
}
