package chat

import (
	"context"
	"strings"
	"testing"

	"connectrpc.com/connect"

	appv1 "app.local/server/gen/app/v1"
)

func TestReplyQuotesPartOfAMessage(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	alice, bob := h.user("Alice"), h.user("Bob")
	chatID := h.group(alice, bob)
	const said = "😀 phần cứng; nhóm phát triển"
	source, err := h.svc.SendMessage(ctx, alice, &appv1.SendMessageRequest{ChatId: chatID, Text: said,
		Entities: []*appv1.MessageEntity{{Type: appv1.EntityType_ENTITY_TYPE_BOLD, Offset: 0, Length: 18}}})
	if err != nil {
		t.Fatal(err)
	}
	seq := source.GetMessage().GetSeq()
	reply := func(q *appv1.ReplyQuote) (*appv1.Message, error) {
		r, err := h.svc.SendMessage(ctx, bob, &appv1.SendMessageRequest{ChatId: chatID, Text: "ừ", ReplyToSeq: seq, ReplyQuote: q})
		return r.GetMessage(), err
	}

	// A wrong offset is put right, and the styling is the message's own.
	m, err := reply(&appv1.ReplyQuote{Text: "nhóm phát triển", Offset: 2,
		Entities: []*appv1.MessageEntity{{Type: appv1.EntityType_ENTITY_TYPE_SPOILER, Offset: 0, Length: 4}}})
	if err != nil {
		t.Fatal(err)
	}
	q := historyOf(t, h, alice, chatID)[m.GetSeq()].GetReplyQuote()
	if q.GetText() != "nhóm phát triển" || q.GetOffset() != 14 || len(q.GetEntities()) != 1 ||
		q.GetEntities()[0].GetType() != appv1.EntityType_ENTITY_TYPE_BOLD || q.GetEntities()[0].GetOffset() != 0 || q.GetEntities()[0].GetLength() != 4 {
		t.Fatalf("quote = %v", q)
	}

	// An edit of the reply keeps its quote; a copy elsewhere does not.
	edited, err := h.svc.EditMessage(ctx, bob, &appv1.EditMessageRequest{ChatId: chatID, Seq: m.GetSeq(), Text: "ừ nhé"})
	if err != nil || edited.GetMessage().GetReplyQuote().GetText() != "nhóm phát triển" {
		t.Fatalf("edited = %v, %v", edited, err)
	}
	copied, err := h.svc.CopyMessage(ctx, bob, &appv1.CopyMessageRequest{FromChatId: chatID, Seq: m.GetSeq(), ToChatId: chatID})
	if err != nil || copied.GetMessage().GetReplyQuote() != nil {
		t.Fatalf("copied = %v, %v", copied, err)
	}

	// What the message never said is not quoted; the reply still goes.
	made, err := reply(&appv1.ReplyQuote{Text: "tôi từ chức"})
	if err != nil || made.GetReplyQuote() != nil || made.GetReplyToSeq() != seq {
		t.Fatalf("made up quote = %v, %v", made, err)
	}
	if _, err := reply(&appv1.ReplyQuote{Text: strings.Repeat("a", quoteUnitsMax+1)}); codeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("long quote: %v", err)
	}

	// Someone who cannot see the message learns nothing about its text.
	hidden, err := h.svc.replyQuote(ctx, h.svc.pool, &memberRow{VisibleFrom: seq + 1}, chatID, seq, &appv1.ReplyQuote{Text: "phần cứng"})
	if err != nil || hidden != nil {
		t.Fatalf("quote of an unseen message = %v, %v", hidden, err)
	}
}
