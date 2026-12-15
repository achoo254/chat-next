package kb

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
)

const demoKit = "demo-tools"

// demoKitFiles is a small plugin named name whose skill says body.
func demoKitFiles(name, body string) []AIKitFile {
	return []AIKitFile{
		{Path: ".claude-plugin/plugin.json", Content: []byte(`{"name": "` + name + `", "description": "Demo tools", "version": "0.0.0", "author": {"name": "demo"}}`)},
		{Path: "skills/demo/SKILL.md", Content: []byte("---\nname: demo\n---\n" + body + "\n")},
		{Path: "skills/demo/scripts/run.sh", Content: []byte("#!/bin/sh\necho demo\n"), Executable: true},
	}
}

func (f *fixture) propose(p AIKitPropose, opID string) AIKitVersion {
	f.t.Helper()
	if p.Summary == "" {
		p.Summary = "Demo change"
	}
	got, err := f.svc.ProposeAIKit(context.Background(), Viewer{f.owner}, p, opID)
	if err != nil {
		f.t.Fatalf("propose %s: %v", opID, err)
	}
	return got
}

func (f *fixture) approveKit(id int64, opID string) AIKitVersion {
	f.t.Helper()
	got, err := f.svc.ReviewAIKit(context.Background(), Viewer{f.owner}, AIKitReview{ID: id, Machine: "mac-1", Report: json.RawMessage(`{"validate":"ok"}`),
		Outcome: KitApprove, Jev: json.RawMessage(`{"verdict":"confident"}`)}, opID)
	if err != nil {
		f.t.Fatalf("approve %d: %v", id, err)
	}
	return got
}

func kitFile(t *testing.T, files []AIKitFile, path string) AIKitFile {
	t.Helper()
	for _, f := range files {
		if f.Path == path {
			return f
		}
	}
	t.Fatalf("no %s in %+v", path, files)
	return AIKitFile{}
}

// A proposal keeps the whole plugin; approval numbers it from the latest
// version, writes the number into plugin.json and supersedes the other
// proposals made from the same base.
func TestAIKitProposeAndApprove(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	p := AIKitPropose{Name: demoKit, BaseVersion: "", Files: demoKitFiles(demoKit, "one")}
	first := f.propose(p, "op-k1")
	if first.Status != KitProposed || first.Version != "" || first.Files != 3 || first.ProposedBy != "session" || first.Bump != "patch" {
		t.Fatalf("proposal %+v", first)
	}
	if again := f.propose(p, "op-k1"); again.ID != first.ID {
		t.Fatalf("a retry proposed again: %d, %d", again.ID, first.ID)
	}
	plugins, err := f.svc.ListAIKit(ctx, me)
	if err != nil || len(plugins) != 1 || plugins[0].Scope != "global" || plugins[0].Pending != 1 || plugins[0].LatestVersion != "" || plugins[0].Description != "Demo tools" {
		t.Fatalf("list %+v %v", plugins, err)
	}
	if _, err := f.svc.ProposeAIKit(ctx, me, AIKitPropose{Name: demoKit, BaseVersion: "1.0.0", Summary: "x", Files: demoKitFiles(demoKit, "x")}, "op-k2"); !errors.Is(err, ErrKitChanged) {
		t.Fatalf("a base the plugin is not at: %v", err)
	}
	queue, err := f.svc.AIKitReviewQueue(ctx, me, 5)
	if err != nil || len(queue) != 1 || queue[0].ID != first.ID || len(queue[0].FileList) != 3 {
		t.Fatalf("queue %+v %v", queue, err)
	}
	if run := kitFile(t, queue[0].FileList, "skills/demo/scripts/run.sh"); !run.Executable {
		t.Fatal("the script lost its mode")
	}

	approved := f.approveKit(first.ID, "op-k3")
	if approved.Version != "1.0.0" || approved.Status != KitApproved || approved.Decision != "jev" || approved.SHA256 == first.SHA256 || approved.ReviewedBy != "mac-1" {
		t.Fatalf("approved %+v", approved)
	}
	got, err := f.svc.GetAIKitVersion(ctx, me, demoKit, "")
	if err != nil || got.Version != "1.0.0" {
		t.Fatalf("get %+v %v", got.AIKitVersion, err)
	}
	manifest := string(kitFile(t, got.FileList, aiKitManifest).Content)
	if !strings.Contains(manifest, `"version": "1.0.0"`) || strings.Index(manifest, `"name"`) > strings.Index(manifest, `"author"`) {
		t.Fatalf("manifest %s", manifest)
	}
	if _, err := f.svc.ReviewAIKit(ctx, me, AIKitReview{ID: first.ID, Machine: "pc-1", Report: json.RawMessage(`{}`), Outcome: KitReject, Reason: "late"}, "op-k4"); !errors.Is(err, ErrKitNotPending) {
		t.Fatalf("a decided proposal reviewed again: %v", err)
	}

	minor := f.propose(AIKitPropose{Name: demoKit, BaseVersion: "1.0.0", Bump: "minor", Files: demoKitFiles(demoKit, "two")}, "op-k5")
	other := f.propose(AIKitPropose{Name: demoKit, BaseVersion: "1.0.0", Files: demoKitFiles(demoKit, "three")}, "op-k6")
	if v := f.approveKit(minor.ID, "op-k7"); v.Version != "1.1.0" {
		t.Fatalf("minor %+v", v)
	}
	history, err := f.svc.AIKitHistory(ctx, me, demoKit)
	if err != nil || len(history) != 3 || history[0].ID != other.ID || history[0].Status != KitRejected || history[0].Reason != "superseded" {
		t.Fatalf("history %+v %v", history, err)
	}
	if queue, err := f.svc.AIKitReviewQueue(ctx, me, 5); err != nil || len(queue) != 0 {
		t.Fatalf("queue after %+v %v", queue, err)
	}
	if old, err := f.svc.GetAIKitVersion(ctx, me, demoKit, "1.0.0"); err != nil || !strings.Contains(string(kitFile(t, old.FileList, "skills/demo/SKILL.md").Content), "one") {
		t.Fatalf("an older version: %v", err)
	}
	if _, err := f.svc.GetAIKitVersion(ctx, me, demoKit, "9.9.9"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("no such version: %v", err)
	}
	if theirs, err := f.svc.ListAIKit(ctx, Viewer{f.other}); err != nil || len(theirs) != 0 {
		t.Fatalf("another user sees %+v %v", theirs, err)
	}
	if _, err := f.svc.GetAIKitVersion(ctx, Viewer{f.other}, demoKit, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another user reads: %v", err)
	}
	if _, err := f.svc.ListAIKit(ctx, Guest); !errors.Is(err, ErrForbidden) {
		t.Fatalf("guest: %v", err)
	}
}

// A proposal is refused before anything is kept when its files could leave
// the plugin's folder, its manifest is missing or names another plugin, it
// is too large, or a text holds a secret.
func TestAIKitProposalChecks(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	with := func(extra ...AIKitFile) []AIKitFile { return append(demoKitFiles(demoKit, "x"), extra...) }
	noise := make([]byte, MaxAIKitBundleBytes+1024)
	if _, err := rand.Read(noise); err != nil {
		t.Fatal(err)
	}
	many := demoKitFiles(demoKit, "x")
	for i := range MaxAIKitFiles {
		many = append(many, AIKitFile{Path: fmt.Sprintf("docs/%d.md", i), Content: []byte("x")})
	}
	for name, files := range map[string][]AIKitFile{
		"absolute":      with(AIKitFile{Path: "/etc/x", Content: []byte("x")}),
		"climbs":        with(AIKitFile{Path: "skills/../../x", Content: []byte("x")}),
		"backslash":     with(AIKitFile{Path: `skills\x`, Content: []byte("x")}),
		"empty part":    with(AIKitFile{Path: "skills//x", Content: []byte("x")}),
		"dot part":      with(AIKitFile{Path: "./x", Content: []byte("x")}),
		"empty":         with(AIKitFile{Path: "", Content: []byte("x")}),
		"twice":         with(AIKitFile{Path: "skills/demo/SKILL.md", Content: []byte("x")}),
		"case twice":    with(AIKitFile{Path: "Skills/demo/SKILL.md", Content: []byte("x")}),
		"file and dir":  with(AIKitFile{Path: "skills/demo/SKILL.md/x", Content: []byte("x")}),
		"no manifest":   demoKitFiles(demoKit, "x")[1:],
		"other name":    demoKitFiles("other-tools", "x"),
		"bad manifest":  append([]AIKitFile{{Path: aiKitManifest, Content: []byte("{")}}, demoKitFiles(demoKit, "x")[1:]...),
		"too many":      many,
		"too large":     with(AIKitFile{Path: "assets/noise.bin", Content: noise}),
		"no files":      nil,
		"control chars": with(AIKitFile{Path: "a\x01b", Content: []byte("x")}),
	} {
		if _, err := f.svc.ProposeAIKit(ctx, me, AIKitPropose{Name: demoKit, Summary: "x", Files: files}, ""); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: %v, want invalid", name, err)
		}
	}
	secret := with(AIKitFile{Path: "skills/demo/config.md", Content: []byte("password = hunter2hunter2")})
	if _, err := f.svc.ProposeAIKit(ctx, me, AIKitPropose{Name: demoKit, Summary: "x", Files: secret}, ""); !errors.Is(err, ErrSecret) || !strings.Contains(err.Error(), "skills/demo/config.md") {
		t.Fatalf("a secret: %v", err)
	}
	if _, err := f.svc.ProposeAIKit(ctx, me, AIKitPropose{Name: demoKit, Summary: "password: hunter2hunter2", Files: with()}, ""); !errors.Is(err, ErrSecret) {
		t.Fatalf("a secret in the summary: %v", err)
	}
	// A binary file is kept as it is.
	bin := with(AIKitFile{Path: "assets/icon.bin", Content: []byte{0xff, 0xfe, 0x00, 0x01}})
	for _, bad := range []AIKitPropose{
		{Name: "Demo", Summary: "x", Files: bin},
		{Name: demoKit, Summary: "", Files: bin},
		{Name: demoKit, Summary: "x", Scope: "repo", Files: bin},
		{Name: demoKit, Summary: "x", Scope: "global", Repo: "github.com/demo/app", Files: bin},
		{Name: demoKit, Summary: "x", Scope: "team", Files: bin},
		{Name: demoKit, Summary: "x", Repo: "github.com/../x", Files: bin},
		{Name: demoKit, Summary: "x", Bump: "huge", Files: bin},
		{Name: demoKit, Summary: "x", BaseVersion: "1.0", Files: bin},
		{Name: demoKit, Summary: "x", ProposedBy: "Bad Machine", Files: bin},
	} {
		if _, err := f.svc.ProposeAIKit(ctx, me, bad, ""); !errors.Is(err, ErrInvalid) {
			t.Errorf("%+v: %v, want invalid", bad.Name+"/"+bad.Scope+"/"+bad.Repo, err)
		}
	}
	repo := f.propose(AIKitPropose{Name: demoKit, Repo: "github.com/demo/app", ProposedBy: "mac-1", Files: bin}, "op-r1")
	if repo.ProposedBy != "mac-1" {
		t.Fatalf("proposed by %q", repo.ProposedBy)
	}
	if got, err := f.svc.ListAIKit(ctx, me); err != nil || got[0].Scope != "repo" || got[0].Repo != "github.com/demo/app" {
		t.Fatalf("a repo plugin: %+v %v", got, err)
	}
	if _, err := f.svc.ProposeAIKit(ctx, me, AIKitPropose{Name: demoKit, Scope: "global", Summary: "x", Files: bin}, ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("another scope for an existing plugin: %v", err)
	}
	// The cap counts plugins not deleted.
	f.exec(`INSERT INTO kb.ai_kit_plugins (owner_id, name, scope, created_at, updated_at)
		SELECT $1, 'kit-' || n, 'global', now(), now() FROM generate_series(1, $2) n`, f.owner, MaxAIKitPlugins-1)
	if _, err := f.svc.ProposeAIKit(ctx, me, AIKitPropose{Name: "one-more", Summary: "x", Files: demoKitFiles("one-more", "x")}, ""); !errors.Is(err, ErrInvalid) {
		t.Fatalf("past the cap: %v", err)
	}
}

// A machine's reject keeps the reason; wait leaves the proposal for the
// owner, who approves only a checked one and may reject any.
func TestAIKitRejectWaitAndOwnerDecision(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	a := f.propose(AIKitPropose{Name: demoKit, Files: demoKitFiles(demoKit, "a")}, "op-a")
	if _, err := f.svc.ReviewAIKit(ctx, me, AIKitReview{ID: a.ID, Machine: "mac-1", Report: json.RawMessage(`{"validate":"failed"}`), Outcome: KitReject}, "op-a1"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a reject without a reason: %v", err)
	}
	if _, err := f.svc.ReviewAIKit(ctx, me, AIKitReview{ID: a.ID, Machine: "mac-1", Report: json.RawMessage(`[1]`), Outcome: KitWait, Jev: json.RawMessage(`{}`)}, "op-a2"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a report that is not an object: %v", err)
	}
	if _, err := f.svc.ReviewAIKit(ctx, me, AIKitReview{ID: a.ID, Machine: "mac-1", Report: json.RawMessage(`{}`), Outcome: KitApprove}, "op-a3"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("an approval without Jev: %v", err)
	}
	rejected, err := f.svc.ReviewAIKit(ctx, me, AIKitReview{ID: a.ID, Machine: "mac-1", Report: json.RawMessage(`{"validate":"failed"}`), Outcome: KitReject, Reason: "plugin validate failed"}, "op-a4")
	if err != nil || rejected.Status != KitRejected || rejected.Reason != "plugin validate failed" || rejected.Decision != "" || rejected.DecidedAt == nil {
		t.Fatalf("rejected %+v %v", rejected, err)
	}
	if plugins, _ := f.svc.ListAIKit(ctx, me); plugins[0].Pending != 0 || plugins[0].LatestVersion != "" {
		t.Fatalf("after a reject %+v", plugins)
	}

	b := f.propose(AIKitPropose{Name: demoKit, Files: demoKitFiles(demoKit, "b")}, "op-b")
	if _, err := f.svc.DecideAIKit(ctx, me, b.ID, true, "", "op-b1"); !errors.Is(err, ErrKitNotPending) {
		t.Fatalf("the owner approves an unchecked proposal: %v", err)
	}
	waiting, err := f.svc.ReviewAIKit(ctx, me, AIKitReview{ID: b.ID, Machine: "pc-1", Report: json.RawMessage(`{"validate":"ok"}`), Outcome: KitWait,
		Jev: json.RawMessage(`{"verdict":"unsure"}`)}, "op-b2")
	if err != nil || waiting.Status != KitProposed || string(waiting.Jev) == "" || waiting.ReviewedBy != "pc-1" {
		t.Fatalf("wait %+v %v", waiting, err)
	}
	if queue, _ := f.svc.AIKitReviewQueue(ctx, me, 5); len(queue) != 0 {
		t.Fatalf("a checked proposal stays in the machine's queue: %+v", queue)
	}
	if _, err := f.svc.DecideAIKit(ctx, Viewer{f.other}, b.ID, true, "", "op-b3"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("another user decides: %v", err)
	}
	approved, err := f.svc.DecideAIKit(ctx, me, b.ID, true, "", "op-b4")
	if err != nil || approved.Version != "1.0.0" || approved.Decision != "owner" {
		t.Fatalf("owner approval %+v %v", approved, err)
	}
	c := f.propose(AIKitPropose{Name: demoKit, BaseVersion: "1.0.0", Files: demoKitFiles(demoKit, "c")}, "op-c")
	if ver, err := f.svc.DecideAIKit(ctx, me, c.ID, false, "not now", "op-c1"); err != nil || ver.Status != KitRejected || ver.Decision != "owner" || ver.Reason != "not now" {
		t.Fatalf("owner reject %+v %v", ver, err)
	}
	if _, err := f.svc.DecideAIKit(ctx, me, c.ID, false, "", "op-c2"); !errors.Is(err, ErrKitNotPending) {
		t.Fatalf("decided twice: %v", err)
	}
}

// A rollback approves the files of an older version under a new number;
// only the machine holding the publish lease marks versions published.
func TestAIKitRollbackAndPublish(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	f.approveKit(f.propose(AIKitPropose{Name: demoKit, Files: demoKitFiles(demoKit, "old")}, "op-1").ID, "op-1a")
	f.approveKit(f.propose(AIKitPropose{Name: demoKit, BaseVersion: "1.0.0", Files: demoKitFiles(demoKit, "broken")}, "op-2").ID, "op-2a")
	pending := f.propose(AIKitPropose{Name: demoKit, BaseVersion: "1.0.1", Files: demoKitFiles(demoKit, "more")}, "op-3")

	back, err := f.svc.RollbackAIKit(ctx, me, AIKitRollback{Name: demoKit, ToVersion: "1.0.0"}, "op-4")
	if err != nil || back.Version != "1.0.2" || back.Decision != "rollback" || back.RollbackOf != "1.0.0" || back.Status != KitApproved || back.BaseVersion != "1.0.1" {
		t.Fatalf("rollback %+v %v", back, err)
	}
	got, err := f.svc.GetAIKitVersion(ctx, me, demoKit, "")
	if err != nil || got.Version != "1.0.2" || !strings.Contains(string(kitFile(t, got.FileList, "skills/demo/SKILL.md").Content), "old") ||
		!strings.Contains(string(kitFile(t, got.FileList, aiKitManifest).Content), `"version": "1.0.2"`) {
		t.Fatalf("after the rollback %+v %v", got.AIKitVersion, err)
	}
	if h, _ := f.svc.AIKitHistory(ctx, me, demoKit); h[1].ID != pending.ID || h[1].Reason != "superseded" {
		t.Fatalf("the waiting proposal: %+v", h[1])
	}
	for _, bad := range []AIKitRollback{{Name: demoKit, ToVersion: "1.0.2"}, {Name: demoKit, ToVersion: "x"}} {
		if _, err := f.svc.RollbackAIKit(ctx, me, bad, ""); !errors.Is(err, ErrInvalid) {
			t.Fatalf("%+v: %v", bad, err)
		}
	}
	for _, bad := range []AIKitRollback{{Name: demoKit, ToVersion: "0.9.0"}, {Name: "none-here", ToVersion: "1.0.0"}} {
		if _, err := f.svc.RollbackAIKit(ctx, me, bad, ""); !errors.Is(err, ErrNotFound) {
			t.Fatalf("%+v: %v", bad, err)
		}
	}

	mac, err := f.svc.ClaimAIKitPublish(ctx, me, "mac-1")
	if err != nil || !mac.Lease || len(mac.Plugins) != 1 || mac.Plugins[0].Version != "1.0.2" || len(mac.Plugins[0].Files) != 3 {
		t.Fatalf("claim %+v %v", mac, err)
	}
	if pc, err := f.svc.ClaimAIKitPublish(ctx, me, "pc-1"); err != nil || pc.Lease || len(pc.Plugins) != 0 {
		t.Fatalf("a second machine while the lease lives: %+v %v", pc, err)
	}
	done := AIKitPublish{Machine: "pc-1", Commit: "abc1234", Versions: []AIKitRef{{Name: demoKit, Version: "1.0.2"}}}
	if _, err := f.svc.AIKitPublished(ctx, me, done, "op-p1"); !errors.Is(err, ErrKitNotPublisher) {
		t.Fatalf("published without the lease: %v", err)
	}
	if machines, _ := f.svc.AIKitMachines(ctx, me); len(machines) != 0 {
		t.Fatalf("machines before any report: %+v", machines)
	}
	done.Machine = "mac-1"
	if n, err := f.svc.AIKitPublished(ctx, me, done, "op-p2"); err != nil || n != 1 {
		t.Fatalf("published %d %v", n, err)
	}
	if n, err := f.svc.AIKitPublished(ctx, me, done, "op-p2"); err != nil || n != 1 {
		t.Fatalf("a retry: %d %v", n, err)
	}
	// The lease went back: the next machine takes it.
	pc, err := f.svc.ClaimAIKitPublish(ctx, me, "pc-1")
	if err != nil || !pc.Lease || pc.Plugins[0].Status != KitPublished || pc.Plugins[0].Files != nil {
		t.Fatalf("after publishing %+v %v", pc, err)
	}
	if v, _ := f.svc.GetAIKitVersion(ctx, me, demoKit, "1.0.2"); v.PublishCommit != "abc1234" || v.PublishedAt == nil {
		t.Fatalf("published version %+v", v.AIKitVersion)
	}
	if _, err := f.svc.AIKitPublished(ctx, me, AIKitPublish{Machine: "pc-1", Commit: "not-hex", Versions: done.Versions}, "op-p3"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a bad commit: %v", err)
	}

	// A deleted plugin goes out of the marketplace; its proposals are rejected.
	waiting := f.propose(AIKitPropose{Name: demoKit, BaseVersion: "1.0.2", Files: demoKitFiles(demoKit, "w")}, "op-5")
	if err := f.svc.DeleteAIKitPlugin(ctx, me, demoKit, "op-6"); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.DeleteAIKitPlugin(ctx, me, "none-here", "op-7"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("delete none: %v", err)
	}
	if h, _ := f.svc.AIKitHistory(ctx, me, demoKit); h[0].ID != waiting.ID || h[0].Reason != "deleted" {
		t.Fatalf("a proposal of a deleted plugin: %+v", h[0])
	}
	if c, _ := f.svc.ClaimAIKitPublish(ctx, me, "pc-1"); !c.Plugins[0].Deleted || c.Plugins[0].Files != nil {
		t.Fatalf("a deleted plugin as claimed: %+v", c.Plugins)
	}
}

// Each machine's report replaces its last one.
func TestAIKitMachineReports(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	me := Viewer{f.owner}
	if err := f.svc.ReportAIKitMachine(ctx, me, "mac-1", json.RawMessage(`{"plugins":[{"name":"demo-tools","version":"1.0.0"}]}`)); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.ReportAIKitMachine(ctx, me, "mac-1", json.RawMessage(`{"plugins":[]}`)); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.ClaimAIKitPublish(ctx, me, "mac-1"); err != nil {
		t.Fatal(err)
	}
	machines, err := f.svc.AIKitMachines(ctx, me)
	if err != nil || len(machines) != 1 || string(machines[0].Report) != `{"plugins": []}` || !machines[0].Publisher {
		t.Fatalf("machines %+v %v", machines, err)
	}
	big := `{"x":"` + strings.Repeat("a", MaxAIKitReportBytes) + `"}`
	for name, report := range map[string]string{"too big": big, "not an object": `[]`, "not JSON": `{`, "empty": ``} {
		if err := f.svc.ReportAIKitMachine(ctx, me, "mac-1", json.RawMessage(report)); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if err := f.svc.ReportAIKitMachine(ctx, me, "mac-1", json.RawMessage(`{"token":"ghp_`+strings.Repeat("a", 36)+`"}`)); !errors.Is(err, ErrSecret) {
		t.Fatalf("a secret: %v", err)
	}
	if err := f.svc.ReportAIKitMachine(ctx, me, "", json.RawMessage(`{}`)); !errors.Is(err, ErrInvalid) {
		t.Fatalf("no machine: %v", err)
	}
	if theirs, err := f.svc.AIKitMachines(ctx, Viewer{f.other}); err != nil || len(theirs) != 0 {
		t.Fatalf("another user sees %+v %v", theirs, err)
	}
}

// The export holds every bundle and an index; deleting the account deletes
// every row of its AI kit.
func TestAIKitExportAndDeleteAccount(t *testing.T) {
	ctx := context.Background()
	f := open(t)
	gone := Viewer{f.gone}
	p, err := f.svc.ProposeAIKit(ctx, gone, AIKitPropose{Name: demoKit, Summary: "x", Files: demoKitFiles(demoKit, "x")}, "op-g1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.ReviewAIKit(ctx, gone, AIKitReview{ID: p.ID, Machine: "mac-1", Report: json.RawMessage(`{}`), Outcome: KitApprove, Jev: json.RawMessage(`{}`)}, "op-g2"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.ProposeAIKit(ctx, gone, AIKitPropose{Name: demoKit, BaseVersion: "1.0.0", Summary: "x", Files: demoKitFiles(demoKit, "y")}, "op-g3"); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.ReportAIKitMachine(ctx, gone, "mac-1", json.RawMessage(`{}`)); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.ClaimAIKitPublish(ctx, gone, "mac-1"); err != nil {
		t.Fatal(err)
	}

	sink := &zipSink{entries: map[string]*bytes.Buffer{}, cap: 1 << 30}
	if err := f.svc.ExportAccount(ctx, f.gone, sink); err != nil {
		t.Fatal(err)
	}
	var index []exportKitPlugin
	if err := json.Unmarshal(sink.entries["kb/ai_kit/index.json"].Bytes(), &index); err != nil {
		t.Fatal(err)
	}
	if len(index) != 1 || len(index[0].Versions) != 2 || index[0].Versions[0].BundleFile != "kb/ai_kit/demo-tools/1.0.0.tar.gz" || !index[0].Versions[1].Included {
		t.Fatalf("index %+v", index)
	}
	files, err := unpackAIKit(sink.entries["kb/ai_kit/demo-tools/1.0.0.tar.gz"].Bytes())
	if err != nil || len(files) != 3 {
		t.Fatalf("exported bundle %+v %v", files, err)
	}
	if _, ok := sink.entries[index[0].Versions[1].BundleFile]; !ok || !strings.Contains(index[0].Versions[1].BundleFile, "proposal-") {
		t.Fatalf("the proposal's bundle %+v", index[0].Versions[1])
	}

	f.deleteAccount(f.gone)
	if _, err := f.svc.DeleteAccount(ctx, f.gone); err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{"ai_kit_plugins", "ai_kit_versions", "ai_kit_machines", "ai_kit_publish_lease"} {
		if n := f.count(`SELECT count(*) FROM kb.`+table+` WHERE owner_id = $1`, f.gone); n != 0 {
			t.Fatalf("%s: %d left", table, n)
		}
	}
}

// The bundle depends only on the files; the manifest keeps its other
// fields in order; versions count up from 1.0.0.
func TestAIKitBundleAndVersions(t *testing.T) {
	files := demoKitFiles(demoKit, "x")
	a, err := packAIKit(files)
	if err != nil {
		t.Fatal(err)
	}
	b, err := packAIKit([]AIKitFile{files[2], files[0], files[1]})
	if err != nil || !bytes.Equal(a, b) {
		t.Fatalf("the order changed the bundle: %v", err)
	}
	out, err := setJSONField([]byte(`{"name":"x","author":{"a":1}}`), "version", "2.0.0")
	if err != nil || string(out) != "{\n  \"name\": \"x\",\n  \"author\": {\n    \"a\": 1\n  },\n  \"version\": \"2.0.0\"\n}\n" {
		t.Fatalf("set %q %v", out, err)
	}
	if _, err := setJSONField([]byte(`[1]`), "version", "1.0.0"); err == nil {
		t.Fatal("an array took a field")
	}
	for _, c := range []struct{ latest, bump, want string }{
		{"", "patch", "1.0.0"}, {"", "major", "1.0.0"}, {"1.0.0", "patch", "1.0.1"}, {"1.2.3", "minor", "1.3.0"}, {"1.2.3", "major", "2.0.0"},
	} {
		if got, err := nextAIKitVersion(c.latest, c.bump); err != nil || got != c.want {
			t.Errorf("%s %s: %s %v, want %s", c.latest, c.bump, got, err, c.want)
		}
	}
}
