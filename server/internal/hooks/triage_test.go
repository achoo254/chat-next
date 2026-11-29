package hooks_test

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/hooks"
	"app.local/server/internal/hooks/format"
)

func TestDecideLetsTheCriticalLabelWinAndDoubtsUnsurePicks(t *testing.T) {
	critical := format.AlertInfo{Name: "AppDown", Severity: "critical"}
	warning := format.AlertInfo{Name: "AppSlow", Severity: "warning"}
	info := format.AlertInfo{Name: "Blip"}
	noJev := errors.New("down")
	cases := []struct {
		alert format.AlertInfo
		pick  hooks.Level
		sure  float64
		err   error
		want  hooks.Level
	}{
		{critical, hooks.LevelMinor, 0.99, nil, hooks.LevelUrgent},
		{warning, hooks.LevelUrgent, 0.3, nil, hooks.LevelUrgent},
		{warning, hooks.LevelMinor, 0.9, nil, hooks.LevelMinor},
		{warning, hooks.LevelMinor, 0.5, nil, hooks.LevelWatch},
		{warning, "", 0, noJev, hooks.LevelWatch},
		{info, "", 0, noJev, hooks.LevelMinor},
	}
	for i, c := range cases {
		if got, _ := hooks.Decide(c.alert, c.pick, c.sure, c.err); got != c.want {
			t.Errorf("case %d: %s, want %s", i, got, c.want)
		}
	}
}

func TestDigestTextListsMinorAlertsWithTheirState(t *testing.T) {
	at := time.Date(2026, 11, 29, 6, 5, 0, 0, time.UTC)
	text := hooks.DigestText([]hooks.DigestRow{
		{Name: "AppSlow", Summary: "scribe chậm", Status: "firing", At: at},
		{Name: "Blip", Status: "resolved", At: at},
	}, time.FixedZone("ICT", 7*3600), 4096)
	for _, want := range []string{"Cảnh báo nhẹ trong giờ qua (2)", "• 13:05 AppSlow (đang có): scribe chậm", "• 13:05 Blip (đã ổn)"} {
		if !strings.Contains(text, want) {
			t.Fatalf("digest %q lacks %q", text, want)
		}
	}
	if hooks.DigestText(nil, time.UTC, 100) != "" {
		t.Fatal("empty digest should be empty")
	}
}

// opsGroup makes chatID the operators' group, as the watchdog would.
func (h *harness) opsGroup(hookID string) {
	h.t.Helper()
	if _, err := h.st.Pool().Exec(context.Background(),
		`INSERT INTO ops_alert_hooks (tenant_id, hook_id) VALUES ($1, $2)`, tenant, hookID); err != nil {
		h.t.Fatal(err)
	}
}

const warningAlert = `{"version":"4","status":"firing","groupKey":"{}:{alertname=\"AppSlow\"}","receiver":"chat",
 "commonLabels":{"alertname":"AppSlow","app":"scribe","severity":"warning"},"commonAnnotations":{"summary":"scribe chậm"},
 "alerts":[{"status":"firing","labels":{"alertname":"AppSlow","app":"scribe","severity":"warning"},
 "annotations":{"summary":"scribe chậm"},"startsAt":"2026-11-29T06:00:00Z"}]}`

// waiting lists the alerts waiting for a level as the operator's machine
// sees them.
func (h *harness) waiting(operator int64) []hooks.WaitingAlert {
	h.t.Helper()
	list, err := h.hooks.AlertsToTriage(context.Background(), operator)
	if err != nil {
		h.t.Fatal(err)
	}
	return list
}

func (h *harness) postWaiting() {
	h.t.Helper()
	if err := h.hooks.PostWaiting(context.Background()); err != nil {
		h.t.Fatal(err)
	}
}

const watchAlert = `{"version":"4","status":"firing","groupKey":"{}:{alertname=\"QueueSlow\"}","receiver":"chat",
 "commonLabels":{"alertname":"QueueSlow","app":"mail","severity":"warning"},"commonAnnotations":{"summary":"hàng đợi chậm"},
 "alerts":[{"status":"firing","labels":{"alertname":"QueueSlow","app":"mail","severity":"warning"},
 "annotations":{"summary":"hàng đợi chậm"},"startsAt":"2026-11-29T06:00:00Z"}]}`

func TestTriageInTheOperatorsGroup(t *testing.T) {
	h := newHarness(t, allowAll{})
	owner := h.user("owner")
	chatID := h.group(owner)
	hook, hookURL := h.create(owner, chatID, "Victoria", appv1.IncomingHookFormat_INCOMING_HOOK_FORMAT_ALERTMANAGER)
	h.opsGroup(hook.GetId())

	// The critical label is urgent at once, without waiting for a machine.
	seq := h.post(hookURL, "", fixture(t, "alertmanager-firing.json")).seq(t)
	if text := h.message(owner, chatID, seq).GetText(); !strings.Contains(text, "🔴 Mức: gấp") {
		t.Fatalf("critical text %q", text)
	}
	if got := h.waiting(owner); len(got) != 0 {
		t.Fatalf("a critical alert waits: %v", got)
	}

	// A warning waits for the operator's machine: answered at once, posted later.
	before := len(h.history(owner, chatID))
	if got := h.post(hookURL, "", warningAlert).seq(t); got != 0 {
		t.Fatalf("waiting alert posted as %d", got)
	}
	list := h.waiting(owner)
	want := format.AlertInfo{Name: "AppSlow", Severity: "warning", Summary: "scribe chậm", App: "scribe", Count: 1}
	if len(list) != 1 || list[0].Alert != want {
		t.Fatalf("waiting %+v, want %+v", list, want)
	}
	// Jev on the machine calls it minor: not posted on its own…
	applied, err := h.hooks.SubmitAlertLevel(context.Background(), owner, list[0].ID, hooks.LevelMinor, 0.9)
	if err != nil || !applied {
		t.Fatalf("submit: %v %v", applied, err)
	}
	if again, err := h.hooks.SubmitAlertLevel(context.Background(), owner, list[0].ID, hooks.LevelUrgent, 0.9); err != nil || again {
		t.Fatalf("a second level was applied: %v %v", again, err)
	}
	h.postWaiting()
	if got := len(h.history(owner, chatID)); got != before {
		t.Fatalf("minor alert posted: %d messages, want %d", got, before)
	}
	// …nor waits again when it repeats.
	if got := h.post(hookURL, "", warningAlert).seq(t); got != 0 {
		t.Fatalf("repeat of a minor alert posted as %d", got)
	}
	if got := h.waiting(owner); len(got) != 0 {
		t.Fatalf("a levelled group waits again: %v", got)
	}
	if err := h.hooks.PostMinorDigests(context.Background()); err != nil {
		t.Fatal(err)
	}
	msgs := h.history(owner, chatID)
	if len(msgs) != before+1 || !strings.Contains(msgs[len(msgs)-1].GetText(), "AppSlow (đang có): scribe chậm") {
		t.Fatalf("digest not posted: %v", msgs[len(msgs)-1].GetText())
	}
	// Nothing changed since: the next hour posts nothing.
	if err := h.hooks.PostMinorDigests(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := len(h.history(owner, chatID)); got != before+1 {
		t.Fatalf("second digest posted again: %d messages", got)
	}

	// A level Jev picked shows it, and the watch level posts silently.
	h.post(hookURL, "", watchAlert)
	list = h.waiting(owner)
	if len(list) != 1 {
		t.Fatalf("waiting %v", list)
	}
	if _, err := h.hooks.SubmitAlertLevel(context.Background(), owner, list[0].ID, hooks.LevelWatch, 0.8); err != nil {
		t.Fatal(err)
	}
	h.postWaiting()
	msgs = h.history(owner, chatID)
	last := msgs[len(msgs)-1]
	if !strings.Contains(last.GetText(), "🟠 Mức: theo dõi (không rung) · Jev xếp") || !last.GetSilent() {
		t.Fatalf("watch alert %q silent %v", last.GetText(), last.GetSilent())
	}
}

func TestWaitingAlertFallsBackToItsLabel(t *testing.T) {
	h := newHarness(t, allowAll{})
	owner := h.user("owner")
	chatID := h.group(owner)
	hook, hookURL := h.create(owner, chatID, "Victoria", appv1.IncomingHookFormat_INCOMING_HOOK_FORMAT_ALERTMANAGER)
	h.opsGroup(hook.GetId())

	if got := h.post(hookURL, "", warningAlert).seq(t); got != 0 {
		t.Fatalf("waiting alert posted as %d", got)
	}
	// The wait is not over: nothing is posted yet.
	before := len(h.history(owner, chatID))
	h.postWaiting()
	if got := len(h.history(owner, chatID)); got != before {
		t.Fatal("posted before its wait ended")
	}
	// No machine answered in time: the warning label decides, and the
	// alert is no longer listed for a level.
	h.hooks.SetAlertWait(0)
	if got := h.waiting(owner); len(got) != 0 {
		t.Fatalf("an alert past its wait is listed: %v", got)
	}
	h.postWaiting()
	msgs := h.history(owner, chatID)
	if len(msgs) != before+1 {
		t.Fatalf("%d messages, want %d", len(msgs), before+1)
	}
	if text := msgs[len(msgs)-1].GetText(); !strings.Contains(text, "🟠 Mức: theo dõi (không rung)") || strings.Contains(text, "Jev xếp") {
		t.Fatalf("fallback text %q", text)
	}
	// Posted once: the next round posts nothing more.
	h.postWaiting()
	if got := len(h.history(owner, chatID)); got != before+1 {
		t.Fatalf("posted twice: %d messages", got)
	}
}

func TestAlertTriageIsForOperatorsOnly(t *testing.T) {
	h := newHarnessOwned(t, allowAll{}, true)
	groupOwner := h.user("owner")
	member := h.user("member")
	stranger := h.user("stranger")
	chatID := h.group(groupOwner, member)
	hook, hookURL := h.create(groupOwner, chatID, "Victoria", appv1.IncomingHookFormat_INCOMING_HOOK_FORMAT_ALERTMANAGER)
	h.opsGroup(hook.GetId())
	h.post(hookURL, "", warningAlert)

	for _, who := range []int64{member, stranger} {
		if _, err := h.hooks.AlertsToTriage(context.Background(), who); !errors.Is(err, hooks.ErrNotOperator) {
			t.Fatalf("user %d listed the waiting alerts: %v", who, err)
		}
	}
	list := h.waiting(h.tenantOwner)
	if len(list) != 1 || len(h.waiting(groupOwner)) != 1 {
		t.Fatalf("operators see %v", list)
	}
	if _, err := h.hooks.SubmitAlertLevel(context.Background(), member, list[0].ID, hooks.LevelMinor, 0.9); !errors.Is(err, hooks.ErrNotOperator) {
		t.Fatalf("a member levelled an alert: %v", err)
	}
	if _, err := h.hooks.SubmitAlertLevel(context.Background(), groupOwner, list[0].ID, "loud", 0.9); err == nil {
		t.Fatal("an unknown level was accepted")
	}
	if applied, err := h.hooks.SubmitAlertLevel(context.Background(), h.tenantOwner, list[0].ID, hooks.LevelUrgent, 0.7); err != nil || !applied {
		t.Fatalf("the tenant's owner could not level: %v %v", applied, err)
	}
}

func TestTriageLeavesOtherChatsAlone(t *testing.T) {
	h := newHarness(t, allowAll{})
	owner := h.user("owner")
	_, hookURL := h.create(owner, h.group(owner), "Someone's alerts", appv1.IncomingHookFormat_INCOMING_HOOK_FORMAT_ALERTMANAGER)
	if seq := h.post(hookURL, "", warningAlert).seq(t); seq == 0 {
		t.Fatal("an alert outside the operators' group was held back")
	}
	var waiting int
	if err := h.st.Pool().QueryRow(context.Background(), `SELECT count(*) FROM alert_triage_waiting`).Scan(&waiting); err != nil {
		t.Fatal(err)
	}
	if waiting != 0 {
		t.Fatal("an alert outside the operators' group waits for Jev")
	}
}
