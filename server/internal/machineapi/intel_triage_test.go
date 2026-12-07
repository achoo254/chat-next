package machineapi

import (
	"context"
	"fmt"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/intelbot"
	"connectrpc.com/connect"
)

// intelTriager stands in for intelbot.Service: one job for one machine.
type intelTriager struct {
	owner, machine int64
	taken          bool
	finished       []string
}

func (f *intelTriager) ClaimTriage(_ context.Context, owner, machineID int64) (intelbot.TriageWork, bool, error) {
	if owner != f.owner || machineID != f.machine || f.taken {
		return intelbot.TriageWork{}, false, nil
	}
	f.taken = true
	return intelbot.TriageWork{JobID: 7, Kind: "intel", Item: "item text", Guide: "guide", Notice: "notice", Language: "vi",
		Lease: 10 * time.Minute}, true, nil
}

func (f *intelTriager) FinishTriage(_ context.Context, owner, machineID, jobID int64, result string, failed bool) error {
	if owner != f.owner || machineID != f.machine || jobID != 7 || !f.taken {
		return intelbot.ErrTriageNotFound
	}
	if !failed && result == "" {
		return fmt.Errorf("%w: empty", intelbot.ErrTriageInvalid)
	}
	f.finished = append(f.finished, result)
	return nil
}

// The machine secret reaches the owner's job; the answers carry what the
// machine needs, and the errors map to their codes. With the bot off both
// calls answer intel_triage_disabled.
func TestIntelTriageCalls(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	machineID, secret := e.register()

	if _, err := e.client.ClaimIntelTriage(ctx, withSecret(&appv1.ClaimIntelTriageRequest{}, secret)); connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Fatalf("bot off: %v", err)
	}
	fake := &intelTriager{owner: e.userID, machine: machineID}
	e.svc.cfg.IntelTriage = fake
	if _, err := e.client.ClaimIntelTriage(ctx, withSecret(&appv1.ClaimIntelTriageRequest{}, wrong(secret))); connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Fatalf("wrong secret: %v", err)
	}
	res, err := e.client.ClaimIntelTriage(ctx, withSecret(&appv1.ClaimIntelTriageRequest{}, secret))
	if err != nil {
		t.Fatal(err)
	}
	m := res.Msg
	if m.GetJobId() != 7 || m.GetItemKind() != "intel" || m.GetItem() != "item text" || m.GetGuide() != "guide" || m.GetNotice() != "notice" ||
		m.GetLanguage() != "vi" || m.GetLeaseMs() != 600_000 {
		t.Fatalf("claim %+v", m)
	}
	if res, err := e.client.ClaimIntelTriage(ctx, withSecret(&appv1.ClaimIntelTriageRequest{}, secret)); err != nil || res.Msg.GetJobId() != 0 {
		t.Fatalf("no job: %+v %v", res, err)
	}

	post := func(r *appv1.PostIntelTriageRequest) error {
		_, err := e.client.PostIntelTriage(ctx, withSecret(r, secret))
		return err
	}
	for _, c := range []struct {
		req  *appv1.PostIntelTriageRequest
		code connect.Code
	}{
		{&appv1.PostIntelTriageRequest{JobId: 0, Result: "x"}, connect.CodeInvalidArgument},
		{&appv1.PostIntelTriageRequest{JobId: 8, Result: "x"}, connect.CodeNotFound},
		{&appv1.PostIntelTriageRequest{JobId: 7}, connect.CodeInvalidArgument},
	} {
		if err := post(c.req); connect.CodeOf(err) != c.code {
			t.Fatalf("%+v: %v", c.req, err)
		}
	}
	if err := post(&appv1.PostIntelTriageRequest{JobId: 7, Result: "kết quả"}); err != nil {
		t.Fatal(err)
	}
	if len(fake.finished) != 1 || fake.finished[0] != "kết quả" {
		t.Fatalf("finished %v", fake.finished)
	}

	// A revoked machine is refused.
	if _, err := e.store.Pool().Exec(ctx, `UPDATE machines SET revoked_at = now() WHERE id = $1`, machineID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.client.ClaimIntelTriage(ctx, withSecret(&appv1.ClaimIntelTriageRequest{}, secret)); connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("revoked: %v", err)
	}
}
