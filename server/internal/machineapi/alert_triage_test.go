package machineapi

import (
	"context"
	"math"
	"sync"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/hooks"
	"app.local/server/internal/hooks/format"
	"connectrpc.com/connect"
)

// triager answers as hooks.Service does for one operator.
type triager struct {
	mu        sync.Mutex
	operator  int64
	submitted []string
	reports   map[string]hooks.OpsReport
}

func (f *triager) isOperator(userID int64) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return userID == f.operator
}

func (f *triager) setOperator(userID int64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.operator = userID
}

func (f *triager) taken() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.submitted...)
}

func (f *triager) AlertsToTriage(_ context.Context, userID int64) ([]hooks.WaitingAlert, error) {
	if !f.isOperator(userID) {
		return nil, hooks.ErrNotOperator
	}
	return []hooks.WaitingAlert{{ID: 7, Alert: format.AlertInfo{Name: "AppSlow", Severity: "warning", Summary: "scribe chậm", Host: "h1", App: "scribe", Count: 2}}}, nil
}

func (f *triager) SubmitAlertLevel(_ context.Context, userID, id int64, level hooks.Level, _ float64) (bool, error) {
	if !f.isOperator(userID) {
		return false, hooks.ErrNotOperator
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.submitted = append(f.submitted, string(level))
	return id == 7, nil
}

func TestAlertTriageCalls(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	id, secret := e.register()

	if _, err := e.client.ListAlertsToTriage(ctx, withSecret(&appv1.ListAlertsToTriageRequest{}, wrong(secret))); connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("wrong secret: %v", err)
	}
	resp, err := e.client.ListAlertsToTriage(ctx, withSecret(&appv1.ListAlertsToTriageRequest{}, secret))
	if err != nil {
		t.Fatal(err)
	}
	got := resp.Msg.GetAlerts()
	if len(got) != 1 || got[0].GetId() != 7 || got[0].GetName() != "AppSlow" || got[0].GetSeverity() != "warning" ||
		got[0].GetSummary() != "scribe chậm" || got[0].GetHost() != "h1" || got[0].GetApp() != "scribe" || got[0].GetCount() != 2 {
		t.Fatalf("alerts %v", got)
	}

	submit := func(req *appv1.SubmitAlertTriageRequest) (*connect.Response[appv1.SubmitAlertTriageResponse], error) {
		return e.client.SubmitAlertTriage(ctx, withSecret(req, secret))
	}
	for _, bad := range []*appv1.SubmitAlertTriageRequest{
		{Id: 7, Probability: 0.9},
		{Id: 7, Level: appv1.AlertLevel_ALERT_LEVEL_MINOR, Probability: 1.5},
		{Id: 7, Level: appv1.AlertLevel_ALERT_LEVEL_MINOR, Probability: math.NaN()},
		{Id: 0, Level: appv1.AlertLevel_ALERT_LEVEL_MINOR, Probability: 0.5},
	} {
		if _, err := submit(bad); connect.CodeOf(err) != connect.CodeInvalidArgument {
			t.Fatalf("%v: %v", bad, err)
		}
	}
	if r, err := submit(&appv1.SubmitAlertTriageRequest{Id: 7, Level: appv1.AlertLevel_ALERT_LEVEL_WATCH, Probability: 0.8}); err != nil || !r.Msg.GetApplied() {
		t.Fatalf("submit: %v %v", r, err)
	}
	if r, err := submit(&appv1.SubmitAlertTriageRequest{Id: 8, Level: appv1.AlertLevel_ALERT_LEVEL_URGENT, Probability: 0.8}); err != nil || r.Msg.GetApplied() {
		t.Fatalf("submit of an alert that no longer waits: %v %v", r, err)
	}
	if got := e.alerts.taken(); len(got) != 2 || got[0] != "watch" || got[1] != "urgent" {
		t.Fatalf("submitted %v", got)
	}

	// A removed machine is refused.
	if err := e.store.RevokeMachine(ctx, tenant, e.userID, id); err != nil {
		t.Fatal(err)
	}
	if _, err := e.client.ListAlertsToTriage(ctx, withSecret(&appv1.ListAlertsToTriageRequest{}, secret)); connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("removed machine: %v", err)
	}
}

func TestAlertTriageIsRefusedToOthers(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	_, secret := e.register()

	// A server without alert triage answers unimplemented.
	bare := &Service{cfg: e.svc.cfg, store: e.store, limiter: e.svc.limiter, logger: quiet}
	bare.cfg.Alerts = nil
	if _, err := bare.ListAlertsToTriage(ctx, withSecret(&appv1.ListAlertsToTriageRequest{}, secret)); connect.CodeOf(err) != connect.CodeUnimplemented {
		t.Fatalf("without triage: %v", err)
	}
	// The machine's owner is not an operator.
	e.alerts.setOperator(e.userID + 1)
	if _, err := e.client.ListAlertsToTriage(ctx, withSecret(&appv1.ListAlertsToTriageRequest{}, secret)); connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("list by a non-operator: %v", err)
	}
	_, err := e.client.SubmitAlertTriage(ctx, withSecret(&appv1.SubmitAlertTriageRequest{Id: 7, Level: appv1.AlertLevel_ALERT_LEVEL_MINOR, Probability: 0.9}, secret))
	if connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("submit by a non-operator: %v", err)
	}
}
