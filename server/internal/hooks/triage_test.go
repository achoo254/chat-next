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

type fixedJudge struct {
	level hooks.Level
	sure  float64
	calls int
}

func (j *fixedJudge) Level(context.Context, format.AlertInfo) (hooks.Level, float64, error) {
	j.calls++
	return j.level, j.sure, nil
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

func TestTriageInTheOperatorsGroup(t *testing.T) {
	judge := &fixedJudge{level: hooks.LevelMinor, sure: 0.9}
	h := newHarnessJudged(t, allowAll{}, judge)
	owner := h.user("owner")
	chatID := h.group(owner)
	hook, hookURL := h.create(owner, chatID, "Victoria", appv1.IncomingHookFormat_INCOMING_HOOK_FORMAT_ALERTMANAGER)
	h.opsGroup(hook.GetId())

	// The critical label is urgent without asking Jev, with a notification.
	seq := h.post(hookURL, "", fixture(t, "alertmanager-firing.json")).seq(t)
	if text := h.message(owner, chatID, seq).GetText(); !strings.Contains(text, "🔴 Mức: gấp") {
		t.Fatalf("critical text %q", text)
	}
	if judge.calls != 0 {
		t.Fatalf("Jev asked %d times for a critical alert", judge.calls)
	}

	// A warning Jev calls minor is not posted on its own…
	if got := h.post(hookURL, "", warningAlert).seq(t); got != 0 {
		t.Fatalf("minor alert posted as %d", got)
	}
	// …nor asked about again when it repeats.
	h.post(hookURL, "", warningAlert)
	if judge.calls != 1 {
		t.Fatalf("Jev asked %d times, want 1", judge.calls)
	}
	before := len(h.history(owner, chatID))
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
}

func TestTriageLeavesOtherChatsAlone(t *testing.T) {
	judge := &fixedJudge{level: hooks.LevelMinor, sure: 0.9}
	h := newHarnessJudged(t, allowAll{}, judge)
	owner := h.user("owner")
	_, hookURL := h.create(owner, h.group(owner), "Someone's alerts", appv1.IncomingHookFormat_INCOMING_HOOK_FORMAT_ALERTMANAGER)
	if seq := h.post(hookURL, "", warningAlert).seq(t); seq == 0 {
		t.Fatal("an alert outside the operators' group was held back")
	}
	if judge.calls != 0 {
		t.Fatal("an alert outside the operators' group went to Jev")
	}
}
