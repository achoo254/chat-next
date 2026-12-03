package api_test

import (
	"context"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/gen/app/v1/appv1connect"
	"app.local/server/internal/api"
	"app.local/server/internal/config"
	"app.local/server/internal/store"
	"connectrpc.com/connect"
)

func (e *env) metricsClient(t *testing.T, username string) appv1connect.MetricsServiceClient {
	t.Helper()
	m := e.member(t, username)
	return appv1connect.NewMetricsServiceClient(m.http, e.srv.URL+"/rpc", withOrigin(e.srv.URL))
}

// metricsDisabledEverywhere checks that every call but the status answers
// metrics_disabled and the status says off.
func metricsDisabledEverywhere(t *testing.T, c appv1connect.MetricsServiceClient, what string) {
	t.Helper()
	ctx := t.Context()
	status, err := c.GetMetricsStatus(ctx, connect.NewRequest(&appv1.GetMetricsStatusRequest{}))
	if err != nil || status.Msg.GetEnabled() {
		t.Fatalf("%s: status %v %v", what, status, err)
	}
	_, err = c.ListMetricBoards(ctx, connect.NewRequest(&appv1.ListMetricBoardsRequest{}))
	kbFails(t, err, connect.CodeFailedPrecondition, "metrics_disabled", what+": list")
	_, err = c.CreateMetricBoard(ctx, connect.NewRequest(&appv1.CreateMetricBoardRequest{Name: "Revenue"}))
	kbFails(t, err, connect.CodeFailedPrecondition, "metrics_disabled", what+": create")
	_, err = c.RenameMetricBoard(ctx, connect.NewRequest(&appv1.RenameMetricBoardRequest{BoardId: 1, Name: "x"}))
	kbFails(t, err, connect.CodeFailedPrecondition, "metrics_disabled", what+": rename")
	_, err = c.DeleteMetricBoard(ctx, connect.NewRequest(&appv1.DeleteMetricBoardRequest{BoardId: 1}))
	kbFails(t, err, connect.CodeFailedPrecondition, "metrics_disabled", what+": delete")
}

func TestMetricsDisabled(t *testing.T) {
	e := newEnv(t)
	metricsDisabledEverywhere(t, e.metricsClient(t, "metricsoff"), "feature off")
}

func TestMetricsOwnersOnly(t *testing.T) {
	var owner int64
	e := newEnvWith(t, func(st *store.Store) {
		u, err := st.UpsertIdPUser(context.Background(), tenantID, store.IdPProfile{Sub: "acc_metricsowner", PreferredUsername: "metricsowner", Name: "Owner"})
		if err != nil {
			t.Fatal(err)
		}
		owner = u.ID
	}, func(c *config.Config, _ *api.Options) {
		c.MetricsEnabled = true
		c.MetricsOwnerIDs = []int64{owner}
	})
	ctx := t.Context()
	own := e.metricsClient(t, "metricsowner")
	metricsDisabledEverywhere(t, e.metricsClient(t, "metricsguest"), "not an owner")

	status, err := own.GetMetricsStatus(ctx, connect.NewRequest(&appv1.GetMetricsStatusRequest{}))
	if err != nil || !status.Msg.GetEnabled() {
		t.Fatalf("owner status: %v %v", status, err)
	}
	created, err := own.CreateMetricBoard(ctx, connect.NewRequest(&appv1.CreateMetricBoardRequest{Name: " Revenue ", OpId: "op-1"}))
	if err != nil || created.Msg.GetBoard().GetName() != "Revenue" || created.Msg.GetBoard().GetCreatedAt() <= 0 {
		t.Fatalf("create: %v %v", created, err)
	}
	id := created.Msg.GetBoard().GetId()
	again, err := own.CreateMetricBoard(ctx, connect.NewRequest(&appv1.CreateMetricBoardRequest{Name: " Revenue ", OpId: "op-1"}))
	if err != nil || again.Msg.GetBoard().GetId() != id {
		t.Fatalf("create again: %v %v", again, err)
	}
	_, err = own.CreateMetricBoard(ctx, connect.NewRequest(&appv1.CreateMetricBoardRequest{Name: "Costs", OpId: "op-1"}))
	kbFails(t, err, connect.CodeInvalidArgument, "metrics_op_reused", "op reused")
	_, err = own.CreateMetricBoard(ctx, connect.NewRequest(&appv1.CreateMetricBoardRequest{Name: "  "}))
	kbFails(t, err, connect.CodeInvalidArgument, "metrics_invalid", "empty name")

	renamed, err := own.RenameMetricBoard(ctx, connect.NewRequest(&appv1.RenameMetricBoardRequest{BoardId: id, Name: "Weekly revenue"}))
	if err != nil || renamed.Msg.GetBoard().GetName() != "Weekly revenue" {
		t.Fatalf("rename: %v %v", renamed, err)
	}
	list, err := own.ListMetricBoards(ctx, connect.NewRequest(&appv1.ListMetricBoardsRequest{}))
	if err != nil || len(list.Msg.GetBoards()) != 1 || list.Msg.GetBoards()[0].GetId() != id {
		t.Fatalf("list: %v %v", list, err)
	}
	_, err = own.RenameMetricBoard(ctx, connect.NewRequest(&appv1.RenameMetricBoardRequest{BoardId: id + 1000, Name: "x"}))
	kbFails(t, err, connect.CodeNotFound, "metrics_not_found", "rename a missing board")
	if _, err := own.DeleteMetricBoard(ctx, connect.NewRequest(&appv1.DeleteMetricBoardRequest{BoardId: id})); err != nil {
		t.Fatal(err)
	}
	_, err = own.DeleteMetricBoard(ctx, connect.NewRequest(&appv1.DeleteMetricBoardRequest{BoardId: id}))
	kbFails(t, err, connect.CodeNotFound, "metrics_not_found", "delete again")
}
