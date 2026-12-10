package machineapi

import (
	"context"
	"testing"

	appv1 "app.local/server/gen/app/v1"
)

// The heartbeat records whether a Claude account is signed in on the
// machine (work_credentials), for webs that still list machines by it.
func TestHeartbeatRecordsWorkCredentials(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	_, secret := e.register()
	for _, creds := range []bool{true, false} {
		if _, err := e.client.Heartbeat(ctx, withSecret(&appv1.HeartbeatRequest{AgentVersion: "3.94.0", WorkCredentials: creds}, secret)); err != nil {
			t.Fatal(err)
		}
		machines, err := e.store.ListMachines(ctx, tenant, e.userID)
		if err != nil || len(machines) != 1 || machines[0].WorkCredentials != creds {
			t.Fatalf("work credentials %v: %+v, %v", creds, machines, err)
		}
	}
}
