package hooks_test

import (
	"context"
	"errors"
	"fmt"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/hooks"
	"app.local/server/internal/store"
)

// machine registers a machine of userID and returns its id.
func (h *harness) machine(userID int64, key byte) int64 {
	h.t.Helper()
	pub := make([]byte, store.MachineKeyLen)
	pub[0] = key
	m, _, err := h.st.RegisterMachine(context.Background(), tenant, userID, store.NewMachine{
		Name: fmt.Sprintf("máy %d", key), OS: "linux", Arch: "x64", AgentVersion: "3.37.0", PublicKey: pub,
	})
	if err != nil {
		h.t.Fatal(err)
	}
	return m.ID
}

func (h *harness) report(r hooks.OpsReport) bool {
	h.t.Helper()
	posted, err := h.hooks.PostOpsReport(context.Background(), r)
	if err != nil {
		h.t.Fatal(err)
	}
	return posted
}

func TestOpsReportsPostOncePerKeyIntoTheOperatorsGroup(t *testing.T) {
	// The tenant's owner is an operator before the operators' group exists.
	h := newHarnessOwned(t, allowAll{}, true)
	ctx := context.Background()
	owner := h.tenantOwner
	chatID := h.group(owner)
	hook, _ := h.create(owner, chatID, "Giám sát", appv1.IncomingHookFormat_INCOMING_HOOK_FORMAT_ALERTMANAGER)
	machine := h.machine(owner, 1)

	// No operators' group yet.
	quota := hooks.OpsReport{UserID: owner, MachineID: machine, Kind: hooks.OpsReportQuota,
		// As the agent masks nguyenan@example.com (maskedEmail in ops-digest-text.ts).
		Text: "Claude 7 ngày: 83%\nTài khoản: ng…an@\u2060example\u2060.com",
		Key:  "0123456789abcdef:7d:1800000000"}
	if _, err := h.hooks.PostOpsReport(ctx, quota); !errors.Is(err, hooks.ErrNoOpsGroup) {
		t.Fatalf("without a group: %v", err)
	}
	h.opsGroup(hook.GetId())
	if _, err := h.st.RenameMachine(ctx, tenant, owner, machine, "Mac mini ở nhà"); err != nil {
		t.Fatal(err)
	}

	before := len(h.history(owner, chatID))
	if !h.report(quota) {
		t.Fatal("warning not posted")
	}
	// The same window of the same AI account, from another machine: not again.
	other := h.machine(owner, 2)
	again := quota
	again.MachineID = other
	if h.report(again) {
		t.Fatal("the same warning posted twice")
	}
	daily := hooks.OpsReport{UserID: owner, MachineID: machine, Kind: hooks.OpsReportDaily, Text: "AI hôm nay: 3 phiên", Key: "2026-11-29"}
	if !h.report(daily) {
		t.Fatal("digest not posted")
	}
	if h.report(daily) {
		t.Fatal("the same digest posted twice")
	}
	list := h.history(owner, chatID)
	if len(list) != before+2 {
		t.Fatalf("%d messages, want %d", len(list), before+2)
	}
	warning, digest := list[len(list)-2], list[len(list)-1]
	if warning.GetText() != quota.Text+"\nMáy báo: Mac mini ở nhà" || warning.GetSilent() || warning.GetIntegrationLabel() != "Giám sát" {
		t.Fatalf("warning %q silent %v label %q", warning.GetText(), warning.GetSilent(), warning.GetIntegrationLabel())
	}
	// Neither "an@example.com", someone else's address, nor "@example".
	if len(warning.GetEntities()) != 0 {
		t.Fatalf("the masked email became %v", warning.GetEntities())
	}
	if digest.GetText() != daily.Text+"\nMáy: Mac mini ở nhà" || !digest.GetSilent() {
		t.Fatalf("digest %q silent %v", digest.GetText(), digest.GetSilent())
	}
}

func TestOpsDigestsComeFromOneMachineOfTheOwner(t *testing.T) {
	h := newHarness(t, allowAll{})
	owner := h.user("owner")
	chatID := h.group(owner)
	hook, _ := h.create(owner, chatID, "Giám sát", appv1.IncomingHookFormat_INCOMING_HOOK_FORMAT_ALERTMANAGER)
	h.opsGroup(hook.GetId())
	first := h.machine(owner, 1)
	second := h.machine(owner, 2)
	digest := func(machine int64, day string, chosen bool) hooks.OpsReport {
		return hooks.OpsReport{UserID: owner, MachineID: machine, Kind: hooks.OpsReportDaily, Text: "AI " + day, Key: day, Chosen: chosen}
	}

	// Nobody chose: the machine registered first sends, the other one does not.
	if h.report(digest(second, "2026-11-27", false)) {
		t.Fatal("the later machine sent the digest")
	}
	if !h.report(digest(first, "2026-11-27", false)) {
		t.Fatal("the first machine's digest not posted")
	}
	// The owner chose the second machine: it sends, and the first one stops.
	if !h.report(digest(second, "2026-11-28", true)) {
		t.Fatal("the chosen machine's digest not posted")
	}
	if h.report(digest(first, "2026-11-29", false)) {
		t.Fatal("the first machine sent while another one is chosen")
	}
	// The chosen machine is removed: the first one sends again.
	if err := h.st.RevokeMachine(context.Background(), tenant, owner, second); err != nil {
		t.Fatal(err)
	}
	if !h.report(digest(first, "2026-11-29", false)) {
		t.Fatal("the first machine's digest not posted once the chosen one is gone")
	}
}

func TestOpsReportsAreRefusedToOthersAndLimited(t *testing.T) {
	h := newHarness(t, allowAll{})
	ctx := context.Background()
	owner := h.user("owner")
	stranger := h.user("stranger")
	chatID := h.group(owner)
	hook, _ := h.create(owner, chatID, "Giám sát", appv1.IncomingHookFormat_INCOMING_HOOK_FORMAT_ALERTMANAGER)
	h.opsGroup(hook.GetId())

	theirs := h.machine(stranger, 9)
	_, err := h.hooks.PostOpsReport(ctx, hooks.OpsReport{UserID: stranger, MachineID: theirs, Kind: hooks.OpsReportQuota, Text: "x",
		Key: "0123456789abcdef:5h:1800000000"})
	if !errors.Is(err, hooks.ErrNotOperator) {
		t.Fatalf("a stranger's machine: %v", err)
	}

	machine := h.machine(owner, 1)
	for i := range 10 {
		if !h.report(hooks.OpsReport{UserID: owner, MachineID: machine, Kind: hooks.OpsReportQuota, Text: "x",
			Key: fmt.Sprintf("0123456789abcdef:5h:%d", 1800000000+i)}) {
			t.Fatalf("report %d not posted", i)
		}
	}
	_, err = h.hooks.PostOpsReport(ctx, hooks.OpsReport{UserID: owner, MachineID: machine, Kind: hooks.OpsReportQuota, Text: "x",
		Key: "0123456789abcdef:5h:1900000000"})
	if !errors.Is(err, hooks.ErrTooManyOpsReports) {
		t.Fatalf("the eleventh report: %v", err)
	}
}
