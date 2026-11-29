package machineapi

import (
	"context"
	"strings"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/replyassist"
	"connectrpc.com/connect"
)

// replyAnnouncer drops the announcements of the reply assistant.
type replyAnnouncer struct{}

func (replyAnnouncer) AnnounceChatAnalysis(context.Context, int64, int64) error   { return nil }
func (replyAnnouncer) AnnounceContactProfile(context.Context, int64, int64) error { return nil }

// The heartbeat records whether the machine keeps work credentials, and only
// such a machine begins a reply analysis.
func TestBeginChatAnalysisNeedsWorkCredentials(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	_, secret := e.register()
	begin := func() error {
		_, err := e.client.BeginChatAnalysis(ctx, withSecret(&appv1.BeginChatAnalysisRequest{ChatId: 42}, secret))
		return err
	}
	if err := begin(); connect.CodeOf(err) != connect.CodeUnimplemented {
		t.Fatalf("without the reply assistant: %v", err)
	}
	replies, err := replyassist.New(e.store.Pool(), tenant, replyAnnouncer{}, quiet)
	if err != nil {
		t.Fatal(err)
	}
	e.svc.cfg.Replies = replies
	if err := begin(); connect.CodeOf(err) != connect.CodePermissionDenied || !strings.Contains(err.Error(), "no_work_credentials") {
		t.Fatalf("without credentials: %v", err)
	}
	heartbeat := func(creds bool) {
		t.Helper()
		if _, err := e.client.Heartbeat(ctx, withSecret(&appv1.HeartbeatRequest{AgentVersion: "3.43.0", WorkCredentials: creds}, secret)); err != nil {
			t.Fatal(err)
		}
	}
	heartbeat(true)
	machines, err := e.store.ListMachines(ctx, tenant, e.userID)
	if err != nil || len(machines) != 1 || !machines[0].WorkCredentials {
		t.Fatalf("machines: %+v, %v", machines, err)
	}
	// With credentials the chat rules apply: the owner is in no chat 42.
	if err := begin(); connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("with credentials, unknown chat: %v", err)
	}
	heartbeat(false)
	if err := begin(); connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("after the credentials went: %v", err)
	}
	if _, err := e.client.PutChatAnalysis(ctx, withSecret(&appv1.PutChatAnalysisRequest{RunId: 1, ChatId: 42, ThroughSeq: 1,
		Model: "sonnet", ResultJson: "[]"}, secret)); connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("a result that is no object: %v", err)
	}
	if _, err := e.client.PutChatAnalysis(ctx, withSecret(&appv1.PutChatAnalysisRequest{RunId: 1, ChatId: 42, ThroughSeq: 1,
		Model: "sonnet", ResultJson: "{}"}, secret)); connect.CodeOf(err) != connect.CodeNotFound {
		t.Fatalf("a run that never began: %v", err)
	}
}
