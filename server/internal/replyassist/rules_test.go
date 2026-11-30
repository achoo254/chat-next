package replyassist

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
)

// A run starts only from a machine with work credentials, for a Telegram
// chat the owner synced, is in and did not hide from AI.
func TestBeginRefusesChatsOutsideTheRules(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	begin := func(chatID int64, creds bool) error {
		_, err := f.svc.BeginChatAnalysis(ctx, f.owner, Begin{MachineID: 1, WorkCredentials: creds, ChatID: chatID})
		return err
	}
	f.exec(`UPDATE chat_members SET hidden_from_ai = true WHERE chat_id = $1 AND user_id = $2`, groupChat, f.owner)
	for _, c := range []struct {
		name  string
		chat  int64
		creds bool
		want  error
	}{
		{"no credentials", dmChat, false, ErrNoCredentials},
		{"zalo", zaloChat, true, ErrNotTelegram},
		{"another owner's bridge", foreignChat, true, ErrNotTelegram},
		{"not a member", plainChat, true, ErrChatNotFound},
		{"unknown", 99, true, ErrChatNotFound},
		{"hidden from AI", groupChat, true, ErrHidden},
	} {
		if err := begin(c.chat, c.creds); !errors.Is(err, c.want) {
			t.Errorf("%s: err = %v, want %v", c.name, err, c.want)
		}
	}
	if n := f.count(`SELECT count(*) FROM reply_analysis_runs`); n != 0 {
		t.Fatalf("%d runs counted for refused chats", n)
	}
	if _, err := f.svc.GetChatAnalysis(ctx, f.owner, zaloChat); !errors.Is(err, ErrNotTelegram) {
		t.Fatalf("GetChatAnalysis of a Zalo chat: %v", err)
	}
}

// A private chat waits on every message of the other person after the
// stored analysis; a group on mentions of the owner and answers to them.
func TestPendingMessages(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	p1 := f.post(dmChat, f.peer, "anh ơi", 0)
	f.post(dmChat, f.owner, "ừ", 0)
	p3 := f.post(dmChat, f.peer, "xong chưa", 0)
	got, err := f.svc.GetChatAnalysis(ctx, f.owner, dmChat)
	if err != nil || !got.GetPending() || !slices.Equal(got.GetPendingSeqs(), []int64{p1, p3}) {
		t.Fatalf("private chat: %v, %v", got, err)
	}
	if got.GetRunsLeft() != DefaultDailyCap || got.GetOpusRunsLeft() != DefaultOpusCap {
		t.Fatalf("runs left = %d / %d", got.GetRunsLeft(), got.GetOpusRunsLeft())
	}

	mine := f.post(groupChat, f.owner, "ai làm báo cáo?", 0)
	f.post(groupChat, f.mate, "chuyện khác", 0)
	reply := f.post(groupChat, f.peer, "em làm", mine)
	mention := f.post(groupChat, f.mate, "@owner xem giúp", 0)
	f.exec(`INSERT INTO message_mentions (user_id, chat_id, seq) VALUES ($1, $2, $3)`, f.owner, groupChat, mention)
	got, err = f.svc.GetChatAnalysis(ctx, f.owner, groupChat)
	if err != nil || !slices.Equal(got.GetPendingSeqs(), []int64{reply, mention}) {
		t.Fatalf("group: %v, %v", got.GetPendingSeqs(), err)
	}
}

// through_seq only moves forward: a result that read no further than the
// stored one is dropped, and only the 5 newest analyses stay.
func TestThroughSeqOnlyMovesForward(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.post(dmChat, f.peer, "1", 0)
	run := func() *appv1.BeginChatAnalysisResponse {
		t.Helper()
		b, err := f.svc.BeginChatAnalysis(ctx, f.owner, Begin{MachineID: 7, WorkCredentials: true, ChatID: dmChat})
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	put := func(runID, through int64) (*appv1.PutChatAnalysisResponse, error) {
		return f.svc.PutChatAnalysis(ctx, f.owner, PutResult{MachineID: 7, Request: &appv1.PutChatAnalysisRequest{
			RunId: runID, ChatId: dmChat, ThroughSeq: through, Model: "sonnet", ResultJson: `{"drafts":["Dạ"]}`,
		}})
	}
	early, late := run(), run()
	f.post(dmChat, f.peer, "2", 0)
	late.ThroughSeq = 2
	if out, err := put(late.GetRunId(), late.GetThroughSeq()); err != nil || !out.GetStored() {
		t.Fatalf("newer result: %v, %v", out, err)
	}
	if out, err := put(early.GetRunId(), early.GetThroughSeq()); err != nil || out.GetStored() {
		t.Fatalf("older result that finished late: %v, %v", out, err)
	}
	if _, err := put(early.GetRunId(), 2); !errors.Is(err, ErrRunNotFound) {
		t.Fatalf("a finished run again: %v", err)
	}
	if _, err := put(run().GetRunId(), 9); err == nil {
		t.Fatal("through_seq past the newest message was stored")
	}
	if _, err := f.svc.PutChatAnalysis(ctx, f.owner, PutResult{MachineID: 8, Request: &appv1.PutChatAnalysisRequest{
		RunId: run().GetRunId(), ChatId: dmChat, ThroughSeq: 2, Model: "sonnet", ResultJson: `{}`}}); !errors.Is(err, ErrRunNotFound) {
		t.Fatalf("a run of another machine: %v", err)
	}
	got, err := f.svc.GetChatAnalysis(ctx, f.owner, dmChat)
	if err != nil || got.GetAnalysis().GetThroughSeq() != 2 || got.GetPending() {
		t.Fatalf("after storing: %v, %v", got, err)
	}
	for i := range 6 {
		f.post(dmChat, f.peer, "more", 0)
		b := run()
		if out, err := put(b.GetRunId(), b.GetThroughSeq()); err != nil || !out.GetStored() {
			t.Fatalf("result %d: %v, %v", i, out, err)
		}
	}
	if n := f.count(`SELECT count(*) FROM chat_reply_analyses WHERE owner_id = $1 AND chat_id = $2`, f.owner, dmChat); n != keptAnalyses {
		t.Fatalf("%d analyses kept", n)
	}
	if len(f.ann.analyses) != 7 {
		t.Fatalf("%d announcements", len(f.ann.analyses))
	}
}

// The daily cap counts runs as they begin, in Asia/Saigon days; the strong
// model has its own cap and is used for deep runs, the boss and NOW chats.
func TestDailyCaps(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	if _, err := f.svc.SetReplySettings(ctx, f.owner, &appv1.ReplySettings{DailyCap: 4, OpusCap: 2}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.SetReplySettings(ctx, f.owner, &appv1.ReplySettings{DailyCap: 4, OpusCap: 5}); err == nil {
		t.Fatal("an opus cap above the daily cap was kept")
	}
	if _, err := f.svc.UpsertContactProfile(ctx, f.owner, &appv1.UpsertContactProfileRequest{
		UserId: f.peer, Role: appv1.ContactRole_CONTACT_ROLE_BOSS}); err != nil {
		t.Fatal(err)
	}
	begin := func(chatID int64, deep bool) (*appv1.BeginChatAnalysisResponse, error) {
		return f.svc.BeginChatAnalysis(ctx, f.owner, Begin{MachineID: 1, WorkCredentials: true, ChatID: chatID, Deep: deep})
	}
	f.post(groupChat, f.mate, "chào", 0)
	if b, err := begin(groupChat, false); err != nil || b.GetOpus() {
		t.Fatalf("plain run: %v, %v", b, err)
	}
	f.post(dmChat, f.peer, "sếp hỏi", 0)
	if b, err := begin(dmChat, false); err != nil || !b.GetOpus() {
		t.Fatalf("the boss waits: %v, %v", b, err)
	}
	if b, err := begin(groupChat, true); err != nil || !b.GetOpus() || b.GetOpusRunsLeft() != 0 || b.GetRunsLeft() != 1 {
		t.Fatalf("deep run: %v, %v", b, err)
	}
	if b, err := begin(groupChat, true); err != nil || b.GetOpus() {
		t.Fatalf("deep run past the opus cap: %v, %v", b, err)
	}
	if _, err := begin(groupChat, false); !errors.Is(err, ErrCapReached) {
		t.Fatalf("past the daily cap: %v", err)
	}
	// 17:00 UTC is midnight in Asia/Saigon: a new day.
	f.clock = f.clock.Add(14 * time.Hour)
	if _, err := begin(groupChat, false); err != nil {
		t.Fatalf("the next day: %v", err)
	}
	s, err := f.svc.GetReplySettings(ctx, f.owner)
	if err != nil || s.GetRunsToday() != 1 || s.GetSettings().GetDailyCap() != 4 {
		t.Fatalf("settings: %v, %v", s, err)
	}
}
