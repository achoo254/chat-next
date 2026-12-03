package machineapi

import (
	"context"
	"strings"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/hooks"
	"connectrpc.com/connect"
)

// PostOpsReport answers as hooks.Service does for one operator: a key
// posts once.
func (f *triager) PostOpsReport(_ context.Context, r hooks.OpsReport) (bool, error) {
	if !f.isOperator(r.UserID) {
		return false, hooks.ErrNotOperator
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.reports == nil {
		f.reports = map[string]hooks.OpsReport{}
	}
	key := string(r.Kind) + ":" + r.Key
	if _, ok := f.reports[key]; ok {
		return false, nil
	}
	f.reports[key] = r
	return true, nil
}

func (f *triager) report(kind hooks.OpsReportKind, key string) (hooks.OpsReport, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r, ok := f.reports[string(kind)+":"+key]
	return r, ok
}

func TestPostOpsReport(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	id, secret := e.register()
	post := func(req *appv1.PostOpsReportRequest, s string) (*connect.Response[appv1.PostOpsReportResponse], error) {
		return e.client.PostOpsReport(ctx, withSecret(req, s))
	}
	daily := &appv1.PostOpsReportRequest{Kind: appv1.OpsReportKind_OPS_REPORT_KIND_DAILY, Text: "AI hôm nay\n3 phiên", Key: "2026-11-29", Chosen: true}

	if _, err := post(daily, ""); connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("without a secret: %v", err)
	}
	if _, err := post(daily, wrong(secret)); connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("wrong secret: %v", err)
	}
	for _, bad := range []*appv1.PostOpsReportRequest{
		{Text: "x", Key: "2026-11-29"},
		{Kind: appv1.OpsReportKind_OPS_REPORT_KIND_DAILY, Text: "  \n ", Key: "2026-11-29"},
		{Kind: appv1.OpsReportKind_OPS_REPORT_KIND_DAILY, Text: strings.Repeat("a", opsReportTextMax+1), Key: "2026-11-29"},
		{Kind: appv1.OpsReportKind_OPS_REPORT_KIND_DAILY, Text: "tab\there", Key: "2026-11-29"},
		{Kind: appv1.OpsReportKind_OPS_REPORT_KIND_DAILY, Text: "ok", Key: "29/11/2026"},
		{Kind: appv1.OpsReportKind_OPS_REPORT_KIND_QUOTA, Text: "ok", Key: "2026-11-29"},
		{Kind: appv1.OpsReportKind_OPS_REPORT_KIND_QUOTA, Text: "ok", Key: "0123456789abcdef:1d:1800000000"},
	} {
		if _, err := post(bad, secret); connect.CodeOf(err) != connect.CodeInvalidArgument {
			t.Fatalf("%v: %v", bad, err)
		}
	}
	if r, err := post(daily, secret); err != nil || !r.Msg.GetPosted() {
		t.Fatalf("daily: %v %v", r, err)
	}
	got, ok := e.alerts.report(hooks.OpsReportDaily, "2026-11-29")
	if !ok || got.MachineID != id || got.UserID != e.userID || !got.Chosen || got.Text != daily.GetText() {
		t.Fatalf("report %+v", got)
	}
	if r, err := post(daily, secret); err != nil || r.Msg.GetPosted() {
		t.Fatalf("the same day again: %v %v", r, err)
	}
	quota := &appv1.PostOpsReportRequest{Kind: appv1.OpsReportKind_OPS_REPORT_KIND_QUOTA, Text: "Claude 7 ngày: 83%", Key: "0123456789abcdef:7d:1800000000"}
	if r, err := post(quota, secret); err != nil || !r.Msg.GetPosted() {
		t.Fatalf("quota: %v %v", r, err)
	}
	// The pace warning of the same 7-day window has a key of its own: it does not stand in for the 80% one.
	pace := &appv1.PostOpsReportRequest{Kind: appv1.OpsReportKind_OPS_REPORT_KIND_QUOTA, Text: "Claude 7 ngày: nhanh hơn nhịp", Key: "0123456789abcdef:7dpace:1800000000"}
	if r, err := post(pace, secret); err != nil || !r.Msg.GetPosted() {
		t.Fatalf("pace: %v %v", r, err)
	}

	// A removed machine is refused.
	if err := e.store.RevokeMachine(ctx, tenant, e.userID, id); err != nil {
		t.Fatal(err)
	}
	if _, err := post(daily, secret); connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("removed machine: %v", err)
	}
}

func TestPostOpsReportIsRefusedToOthers(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	_, secret := e.register()
	req := &appv1.PostOpsReportRequest{Kind: appv1.OpsReportKind_OPS_REPORT_KIND_QUOTA, Text: "Claude 5 giờ sắp đầy", Key: "0123456789abcdef:5h:1800000000"}

	bare := &Service{cfg: e.svc.cfg, store: e.store, limiter: e.svc.limiter, logger: quiet}
	bare.cfg.Reports = nil
	if _, err := bare.PostOpsReport(ctx, withSecret(req, secret)); connect.CodeOf(err) != connect.CodeUnimplemented {
		t.Fatalf("without reports: %v", err)
	}
	e.alerts.setOperator(e.userID + 1)
	_, err := e.client.PostOpsReport(ctx, withSecret(req, secret))
	if connect.CodeOf(err) != connect.CodePermissionDenied || !strings.Contains(err.Error(), "not_operator") {
		t.Fatalf("a non-operator's machine: %v", err)
	}
	if _, ok := e.alerts.report(hooks.OpsReportQuota, req.GetKey()); ok {
		t.Fatal("a non-operator's report was kept")
	}
}
