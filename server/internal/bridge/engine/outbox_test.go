package engine_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/bridge"
	"app.local/server/internal/bridge/contracttest"
	"app.local/server/internal/bridge/engine"
	"app.local/server/internal/bridge/feature"
	"app.local/server/internal/chat"
	"app.local/server/internal/media"
)

// twoWay enables g1 with two imported messages and turns on sending.
func (e *env) twoWay() int64 {
	e.t.Helper()
	conv := e.group("g1")
	e.fake.AddHistory("g1", e.msg("m1", lan, "tin 1", 1), e.msg("m2", lan, "tin 2", 2))
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"tin 1", "tin 2"})
	if err := e.chat.SetImportedDirection(context.Background(), e.owner, chatID, chat.DirectionBoth); err != nil {
		e.t.Fatal(err)
	}
	return chatID
}

func (e *env) say(chatID int64, text string) int64 {
	e.t.Helper()
	r, err := e.chat.SendMessage(context.Background(), e.owner, &appv1.SendMessageRequest{ChatId: chatID, Text: text})
	if err != nil {
		e.t.Fatal(err)
	}
	return r.GetMessage().GetSeq()
}

func (e *env) outboxStatus(chatID, seq int64, op string) string {
	var s string
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT status FROM external_outbox WHERE chat_id = $1 AND seq = $2 AND op = $3`, chatID, seq, op).Scan(&s); err != nil {
		return "none"
	}
	return s
}

func (e *env) waitOutbox(chatID, seq int64, op, want string) {
	e.t.Helper()
	e.eventually(func() bool { return e.outboxStatus(chatID, seq, op) == want },
		func() string {
			return fmt.Sprintf("outbox %s of seq %d = %q, want %q", op, seq, e.outboxStatus(chatID, seq, op), want)
		})
}

func sentTexts(f interface{ Sent() []bridge.OutMessage }) []string {
	var out []string
	for _, m := range f.Sent() {
		out = append(out, m.Text)
	}
	return out
}

func TestChatMessageIsSentAndItsEchoIsNotImportedAgain(t *testing.T) {
	e := newEnv(t)
	chatID := e.twoWay()
	seq := e.say(chatID, "xin chào")
	e.waitOutbox(chatID, seq, "send", "sent")
	if got := sentTexts(e.fake); fmt.Sprint(got) != "[xin chào]" {
		t.Fatalf("sent = %v, want the one message", got)
	}
	if m := e.fake.Sent()[0]; m.Conversation != "g1" || m.RandomID <= 0 {
		t.Fatalf("sent message = %+v, want conversation g1 and the stored random id", m)
	}
	var key string
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT external_msg_id FROM external_messages WHERE chat_id = $1 AND seq = $2`, chatID, seq).Scan(&key); err != nil || key == "" {
		t.Fatalf("the sent message has no key (%v): its echo would be imported as a second message", err)
	}
	// The fake sends the message back as an event of the account owner, as an
	// app may; it must not become a second message in Chat.
	time.Sleep(300 * time.Millisecond)
	e.waitTexts(chatID, []string{"tin 1", "tin 2", "xin chào"})
}

func TestSendsGoOutInOrderAndAFloodWaitPausesThem(t *testing.T) {
	e := newEnv(t)
	chatID := e.twoWay()
	e.fake.FailSend(&bridge.RateLimitError{RetryAfter: 80 * time.Millisecond})
	a := e.say(chatID, "a")
	b := e.say(chatID, "b")
	e.waitOutbox(chatID, b, "send", "sent")
	e.waitOutbox(chatID, a, "send", "sent")
	if got := sentTexts(e.fake); fmt.Sprint(got) != "[a b]" {
		t.Fatalf("sent = %v, want a then b", got)
	}
}

func TestAFailureForGoodDoesNotHoldBackTheNextMessage(t *testing.T) {
	e := newEnv(t)
	chatID := e.twoWay()
	e.fake.FailSend(fmt.Errorf("channel: %w", bridge.ErrNotAllowed))
	a := e.say(chatID, "refused")
	b := e.say(chatID, "goes")
	e.waitOutbox(chatID, b, "send", "sent")
	if got := e.outboxStatus(chatID, a, "send"); got != "failed" {
		t.Fatalf("refused message status = %q, want failed", got)
	}
	var reason string
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT last_error FROM external_outbox WHERE chat_id = $1 AND seq = $2`, chatID, a).Scan(&reason); err != nil || !strings.Contains(reason, "not allowed") {
		t.Fatalf("reason = %q (%v), want the refusal kept for the user", reason, err)
	}
}

func TestATemporaryFailureIsRetriedInPlace(t *testing.T) {
	e := newEnv(t)
	chatID := e.twoWay()
	e.fake.FailSend(errors.New("connection reset"), errors.New("connection reset"))
	a := e.say(chatID, "first")
	b := e.say(chatID, "second")
	e.waitOutbox(chatID, b, "send", "sent")
	if got := sentTexts(e.fake); fmt.Sprint(got) != "[first second]" {
		t.Fatalf("sent = %v: a retry must keep the order", got)
	}
	var attempts int
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT attempts FROM external_outbox WHERE chat_id = $1 AND seq = $2`, chatID, a).Scan(&attempts); err != nil || attempts != 3 {
		t.Fatalf("attempts = %d (%v), want 3 (two failures and the send)", attempts, err)
	}
}

func TestAMessageInFlightDuringACrashIsNotSentTwice(t *testing.T) {
	e := newEnv(t)
	chatID := e.twoWay()
	e.stop()
	e.fake.EchoSent = false // the app does not send a message back to the session that sent it
	seq := e.say(chatID, "maybe sent")
	var randomID int64
	if err := e.st.Pool().QueryRow(context.Background(), `UPDATE external_outbox SET status = 'sending', attempts = 1 WHERE chat_id = $1 AND seq = $2 RETURNING random_id`, chatID, seq).Scan(&randomID); err != nil {
		t.Fatal(err)
	}
	// The app took the message, then the server died before it wrote the key.
	took, err := e.fake.SendMessage(context.Background(), bridge.Account{}, bridge.OutMessage{Conversation: "g1", Text: "maybe sent", RandomID: randomID})
	if err != nil {
		t.Fatal(err)
	}
	e.start()
	e.waitOutbox(chatID, seq, "send", "sent")
	if n := len(e.fake.Sent()); n != 1 {
		t.Fatalf("the app holds %d messages, want 1: the repeat must carry the same random id", n)
	}
	var key string
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT external_msg_id FROM external_messages WHERE chat_id = $1 AND seq = $2`, chatID, seq).Scan(&key); err != nil || key != took.IDs[0] {
		t.Fatalf("key = %q (%v), want the id the app gave the first time %q", key, err, took.IDs[0])
	}
}

func TestASendInFlightForTooLongIsLeftToTheUser(t *testing.T) {
	e := newEnv(t)
	chatID := e.twoWay()
	e.stop()
	seq := e.say(chatID, "who knows")
	if _, err := e.st.Pool().Exec(context.Background(), `UPDATE external_outbox SET status = 'sending', updated_at = now() - interval '1 hour' WHERE chat_id = $1 AND seq = $2`, chatID, seq); err != nil {
		t.Fatal(err)
	}
	e.start()
	e.waitOutbox(chatID, seq, "send", "unknown")
	time.Sleep(200 * time.Millisecond)
	if n := len(e.fake.Sent()); n != 0 {
		t.Fatalf("%d messages were sent, want none until the user decides", n)
	}
}

func TestEditAndDeleteOfASentMessageReachTheOtherApp(t *testing.T) {
	e := newEnv(t)
	chatID := e.twoWay()
	seq := e.say(chatID, "one")
	e.waitOutbox(chatID, seq, "send", "sent")
	var key string
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT external_msg_id FROM external_messages WHERE chat_id = $1 AND seq = $2`, chatID, seq).Scan(&key); err != nil {
		t.Fatal(err)
	}
	if _, err := e.chat.EditMessage(context.Background(), e.owner, &appv1.EditMessageRequest{ChatId: chatID, Seq: seq, Text: "one, corrected"}); err != nil {
		t.Fatal(err)
	}
	e.waitOutbox(chatID, seq, "edit", "sent")
	edits := e.fake.Edits()
	if len(edits) != 1 || edits[0].ID != key || edits[0].Conversation != "g1" || edits[0].Text != "one, corrected" {
		t.Fatalf("edits = %+v, want the new text on message %s", edits, key)
	}
	if _, err := e.chat.DeleteMessages(context.Background(), e.owner, chatID, []int64{seq}, true); err != nil {
		t.Fatal(err)
	}
	e.waitOutbox(chatID, seq, "delete", "sent")
	dels := e.fake.Deletes()
	if len(dels) != 1 || dels[0].Conversation != "g1" || fmt.Sprint(dels[0].IDs) != "["+key+"]" {
		t.Fatalf("deletes = %+v, want message %s of g1", dels, key)
	}
}

func TestAReplyPointsAtTheMessageAnsweredInTheOtherApp(t *testing.T) {
	e := newEnv(t)
	chatID := e.twoWay()
	var target int64
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT seq FROM external_messages WHERE chat_id = $1 AND external_msg_id = 'm1'`, chatID).Scan(&target); err != nil {
		t.Fatal(err)
	}
	var original string
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT text FROM messages WHERE chat_id = $1 AND seq = $2`, chatID, target).Scan(&original); err != nil || original == "" {
		t.Fatalf("original = %q, %v", original, err)
	}
	r, err := e.chat.SendMessage(context.Background(), e.owner, &appv1.SendMessageRequest{ChatId: chatID, Text: "re", ReplyToSeq: target,
		ReplyQuote: &appv1.ReplyQuote{Text: original[:1]}})
	if err != nil {
		t.Fatal(err)
	}
	e.waitOutbox(chatID, r.GetMessage().GetSeq(), "send", "sent")
	got := e.fake.Sent()[0]
	if got.ReplyTo != "m1" {
		t.Fatalf("reply_to = %q, want m1", got.ReplyTo)
	}
	if got.Quote == nil || got.Quote.Text != original[:1] || got.Quote.Offset != 0 {
		t.Fatalf("quote = %+v, want %q at 0", got.Quote, original[:1])
	}
}

func TestStylingGoesOutAsTheOtherAppsKinds(t *testing.T) {
	e := newEnv(t)
	chatID := e.twoWay()
	r, err := e.chat.SendMessage(context.Background(), e.owner, &appv1.SendMessageRequest{ChatId: chatID, Text: "bold link",
		Entities: []*appv1.MessageEntity{
			{Type: appv1.EntityType_ENTITY_TYPE_BOLD, Offset: 0, Length: 4},
			{Type: appv1.EntityType_ENTITY_TYPE_TEXT_LINK, Offset: 5, Length: 4, Url: "https://example.com"},
		}})
	if err != nil {
		t.Fatal(err)
	}
	e.waitOutbox(chatID, r.GetMessage().GetSeq(), "send", "sent")
	got := e.fake.Sent()[0].Entities
	if len(got) != 2 || got[0].Kind != "bold" || got[1].Kind != "link" || got[1].URL != "https://example.com" || got[1].Offset != 5 {
		t.Fatalf("entities = %+v, want bold and a link", got)
	}
}

func TestARevokedSessionStopsSendingAndKeepsWhatWasQueued(t *testing.T) {
	e := newEnv(t)
	chatID := e.twoWay()
	e.fake.FailSend(bridge.ErrSessionRevoked)
	seq := e.say(chatID, "kept")
	e.eventually(func() bool {
		var status string
		_ = e.st.Pool().QueryRow(context.Background(), `SELECT status FROM external_accounts WHERE id = $1`, e.account).Scan(&status)
		return status == "needs_login"
	}, func() string { return "account never needed a new login" })
	if got := e.outboxStatus(chatID, seq, "send"); got != "pending" {
		t.Fatalf("message status = %q, want it kept pending for after the new login", got)
	}
}

func TestAnAlbumGoesOutAsOneSendAndEachItemGetsItsKey(t *testing.T) {
	e := newEnvWithMedia(t, true)
	chatID := e.twoWay()
	ctx := context.Background()
	var files []string
	for i, body := range []string{"first file", "second file"} {
		f, err := e.media.UploadStream(ctx, e.owner, media.StreamUpload{Kind: appv1.MediaKind_MEDIA_KIND_DOCUMENT, FileName: fmt.Sprintf("f%d.txt", i),
			Body: strings.NewReader(body), MaxBytes: 1 << 20})
		if err != nil {
			t.Fatal(err)
		}
		files = append(files, f.PublicID)
	}
	r, err := e.chat.SendAlbum(ctx, e.owner, &appv1.SendAlbumRequest{ChatId: chatID, Items: []*appv1.AlbumItem{
		{FileId: files[0], Text: "the album"}, {FileId: files[1]},
	}})
	if err != nil {
		t.Fatal(err)
	}
	seqs := []int64{r.GetMessages()[0].GetSeq(), r.GetMessages()[1].GetSeq()}
	e.waitOutbox(chatID, seqs[1], "send", "sent")
	sent := e.fake.Sent()
	if len(sent) != 1 || len(sent[0].Media) != 2 || sent[0].Text != "the album" {
		t.Fatalf("sent = %+v, want one send of two files captioned by the first", sent)
	}
	for i, m := range sent[0].Media {
		rc, err := m.Open()
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(rc)
		_ = rc.Close()
		if want := []string{"first file", "second file"}[i]; string(body) != want || m.Kind != "document" || m.Name == "" {
			t.Fatalf("item %d = %q kind %q name %q, want %q as a document", i, body, m.Kind, m.Name, want)
		}
	}
	var keys int
	if err := e.st.Pool().QueryRow(ctx, `SELECT count(*) FROM external_messages WHERE chat_id = $1 AND seq = ANY($2)`, chatID, seqs).Scan(&keys); err != nil || keys != 2 {
		t.Fatalf("%d keys for the two items (%v), want 2", keys, err)
	}
}

// A caption on a later item of an album goes out on that item, with its styling.
func TestACaptionOnALaterAlbumItemGoesOutOnThatItem(t *testing.T) {
	e := newEnvWithMedia(t, true)
	chatID := e.twoWay()
	ctx := context.Background()
	var files []string
	for _, body := range []string{"first file", "second file"} {
		f, err := e.media.UploadStream(ctx, e.owner, media.StreamUpload{Kind: appv1.MediaKind_MEDIA_KIND_DOCUMENT, FileName: "f.txt",
			Body: strings.NewReader(body), MaxBytes: 1 << 20})
		if err != nil {
			t.Fatal(err)
		}
		files = append(files, f.PublicID)
	}
	r, err := e.chat.SendAlbum(ctx, e.owner, &appv1.SendAlbumRequest{ChatId: chatID, Items: []*appv1.AlbumItem{
		{FileId: files[0]},
		{FileId: files[1], Text: "bold end", Entities: []*appv1.MessageEntity{{Type: appv1.EntityType_ENTITY_TYPE_BOLD, Offset: 0, Length: 4}}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	e.waitOutbox(chatID, r.GetMessages()[1].GetSeq(), "send", "sent")
	sent := e.fake.Sent()
	if len(sent) != 1 || len(sent[0].Media) != 2 || sent[0].Text != "" || sent[0].Media[0].Caption != "" {
		t.Fatalf("sent = %+v, want one album whose first item has no text", sent)
	}
	if last := sent[0].Media[1]; last.Caption != "bold end" || len(last.Entities) != 1 || last.Entities[0].Kind != "bold" {
		t.Fatalf("second item = %q %+v, want its own caption in bold", last.Caption, last.Entities)
	}
}

// readOnlyApp is an app that cannot be written to and reads neither topics nor
// pins: messages only come in, the rest is what the fake it wraps supports.
type readOnlyApp struct{ *contracttest.Fake }

func (r readOnlyApp) Features() map[feature.Feature]feature.Support {
	sup := r.Fake.Features()
	sup[feature.Messages] = feature.Support{In: true}
	delete(sup, feature.Topics)
	delete(sup, feature.Pins)
	return sup
}

func (e *env) direction(chatID int64) string {
	var d string
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT direction FROM external_chats WHERE chat_id = $1`, chatID).Scan(&d); err != nil {
		e.t.Fatal(err)
	}
	return d
}

func TestANewChatSendsBothWaysWhenTheAppCanBeWrittenTo(t *testing.T) {
	e := newEnv(t)
	conv := e.group("g1")
	eng := e.start()
	chatID, err := eng.EnableConversation(context.Background(), e.owner, e.account, conv.ID, 100, "")
	if err != nil {
		t.Fatal(err)
	}
	if got := e.direction(chatID); got != chat.DirectionBoth {
		t.Fatalf("direction of a new chat = %q, want both by default", got)
	}
	e2 := newEnv(t)
	conv2 := e2.group("g1")
	chat2, err := e2.start().EnableConversation(context.Background(), e2.owner, e2.account, conv2.ID, 100, chat.DirectionIn)
	if err != nil {
		t.Fatal(err)
	}
	if got := e2.direction(chat2); got != chat.DirectionIn {
		t.Fatalf("direction asked for in = %q", got)
	}
}

func TestAChatOfAnAppThatCannotBeWrittenToStaysReadOnly(t *testing.T) {
	e := newEnv(t)
	e.adapter = readOnlyApp{e.fake}
	conv := e.group("g1")
	eng := e.start()
	ctx := context.Background()
	chatID, err := eng.EnableConversation(ctx, e.owner, e.account, conv.ID, 100, chat.DirectionBoth)
	if err != nil {
		t.Fatal(err)
	}
	if got := e.direction(chatID); got != chat.DirectionIn {
		t.Fatalf("direction = %q, want in: the app has no send", got)
	}
	if err := eng.SetDirection(ctx, e.owner, e.account, conv.ID, chat.DirectionBoth); !errors.Is(err, engine.ErrSendUnsupported) {
		t.Fatalf("switching to both = %v, want ErrSendUnsupported", err)
	}
}

func TestOnlyTheOwnerSwitchesTheDirectionAndGoingBackDropsTheQueue(t *testing.T) {
	e := newEnv(t)
	chatID := e.twoWay()
	ctx := context.Background()
	eng := e.start()
	if err := eng.SetDirection(ctx, e.owner+1, e.account, "g1", chat.DirectionIn); !errors.Is(err, engine.ErrNotFound) {
		t.Fatalf("a stranger switching the direction = %v, want ErrNotFound", err)
	}
	if err := eng.SetDirection(ctx, e.owner, e.account, "nope", chat.DirectionIn); !errors.Is(err, engine.ErrNotFound) {
		t.Fatalf("a conversation that is not synced = %v, want ErrNotFound", err)
	}
	e.stop() // so the message waits in the queue
	seq := e.say(chatID, "will not go")
	if err := e.engine().SetDirection(ctx, e.owner, e.account, "g1", chat.DirectionIn); err != nil {
		t.Fatal(err)
	}
	if got := e.outboxStatus(chatID, seq, "send"); got != "cancelled" {
		t.Fatalf("queued message after going back to in = %q, want cancelled", got)
	}
	if err := e.engine().SetDirection(ctx, e.owner, e.account, "g1", chat.DirectionBoth); err != nil {
		t.Fatal(err)
	}
	if got := e.direction(chatID); got != chat.DirectionBoth {
		t.Fatalf("direction = %q after switching on again", got)
	}
}

func TestTheOutboxListsWhatFailedAndRetryingSendsIt(t *testing.T) {
	e := newEnv(t)
	chatID := e.twoWay()
	ctx := context.Background()
	eng := e.start()
	e.fake.FailSend(fmt.Errorf("channel: %w", bridge.ErrNotAllowed))
	seq := e.say(chatID, "refused once")
	e.waitOutbox(chatID, seq, "send", "failed")
	items, err := eng.Outbox(ctx, e.owner, chatID)
	if err != nil || len(items) != 1 || items[0].Seq != seq || items[0].Op != "send" || items[0].Status != "failed" || !strings.Contains(items[0].LastError, "not allowed") {
		t.Fatalf("outbox = %+v, %v; want the failed send with its reason", items, err)
	}
	if _, err := eng.Outbox(ctx, e.owner+1, chatID); !errors.Is(err, engine.ErrNotFound) {
		t.Fatalf("outbox of someone else's chat = %v, want ErrNotFound", err)
	}
	if err := eng.RetryMessage(ctx, e.owner+1, chatID, seq); !errors.Is(err, engine.ErrNotFound) {
		t.Fatalf("a stranger retrying = %v, want ErrNotFound", err)
	}
	if err := eng.RetryMessage(ctx, e.owner, chatID, seq); err != nil {
		t.Fatal(err)
	}
	e.waitOutbox(chatID, seq, "send", "sent")
	if items, err := eng.Outbox(ctx, e.owner, chatID); err != nil || len(items) != 0 {
		t.Fatalf("outbox after the retry went out = %+v, %v; want it empty", items, err)
	}
	if err := eng.RetryMessage(ctx, e.owner, chatID, seq); !errors.Is(err, engine.ErrNotFound) {
		t.Fatalf("retrying what was sent = %v, want ErrNotFound", err)
	}
	if got := sentTexts(e.fake); fmt.Sprint(got) != "[refused once]" {
		t.Fatalf("sent = %v, want the message once", got)
	}
}

func TestDeletingAFailedMessageGivesItUp(t *testing.T) {
	e := newEnv(t)
	chatID := e.twoWay()
	e.fake.FailSend(fmt.Errorf("channel: %w", bridge.ErrNotAllowed))
	seq := e.say(chatID, "give up")
	e.waitOutbox(chatID, seq, "send", "failed")
	if _, err := e.chat.DeleteMessages(context.Background(), e.owner, chatID, []int64{seq}, true); err != nil {
		t.Fatal(err)
	}
	if got := e.outboxStatus(chatID, seq, "send"); got != "cancelled" {
		t.Fatalf("status after deleting the failed message = %q, want cancelled", got)
	}
	if items, err := e.engine().Outbox(context.Background(), e.owner, chatID); err != nil || len(items) != 0 {
		t.Fatalf("outbox = %+v, %v; want nothing left to show", items, err)
	}
}

func TestAFailedEditCanBeDismissedButASendCannot(t *testing.T) {
	e := newEnv(t)
	chatID := e.twoWay()
	ctx := context.Background()
	eng := e.start()
	seq := e.say(chatID, "sent")
	e.waitOutbox(chatID, seq, "send", "sent")
	if _, err := e.st.Pool().Exec(ctx, `
		INSERT INTO external_outbox (account_id, external_chat_id, chat_id, seq, op, status, last_error)
		SELECT account_id, external_chat_id, chat_id, seq, 'edit', 'failed', 'edit expired' FROM external_outbox WHERE chat_id = $1 AND seq = $2 AND op = 'send'`, chatID, seq); err != nil {
		t.Fatal(err)
	}
	if err := eng.DismissMessage(ctx, e.owner+1, chatID, seq); !errors.Is(err, engine.ErrNotFound) {
		t.Fatalf("a stranger dismissing = %v, want ErrNotFound", err)
	}
	if err := eng.DismissMessage(ctx, e.owner, chatID, seq); err != nil {
		t.Fatal(err)
	}
	if got := e.outboxStatus(chatID, seq, "edit"); got != "cancelled" {
		t.Fatalf("edit status after dismissing = %q, want cancelled", got)
	}
	if err := eng.DismissMessage(ctx, e.owner, chatID, seq); !errors.Is(err, engine.ErrNotFound) {
		t.Fatalf("dismissing again = %v, want ErrNotFound (nothing left)", err)
	}
	// A failed send is given up by deleting the message, not dismissed.
	e.fake.FailSend(fmt.Errorf("x: %w", bridge.ErrNotAllowed))
	bad := e.say(chatID, "refused")
	e.waitOutbox(chatID, bad, "send", "failed")
	if err := eng.DismissMessage(ctx, e.owner, chatID, bad); !errors.Is(err, engine.ErrNotFound) {
		t.Fatalf("dismissing a failed send = %v, want ErrNotFound", err)
	}
}
