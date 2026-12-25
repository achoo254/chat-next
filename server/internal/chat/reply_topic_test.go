package chat

import (
	"context"
	"testing"

	"connectrpc.com/connect"

	appv1 "app.local/server/gen/app/v1"
)

func TestAReplyGoesIntoTheTopicOfTheMessageItAnswers(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	admin, member := h.user("admin"), h.user("member")
	chatID := h.group(admin, member)
	on := true
	if _, err := h.svc.UpdateChatInfo(ctx, admin, &appv1.UpdateChatInfoRequest{ChatId: chatID, Forum: &on}); err != nil {
		t.Fatal(err)
	}
	topic, _, err := h.svc.CreateForumTopic(ctx, admin, &appv1.CreateForumTopicRequest{ChatId: chatID, Title: "Alerts"})
	if err != nil {
		t.Fatal(err)
	}
	send := func(text string, topicID, replyTo int64) (*appv1.Message, error) {
		r, err := h.svc.SendMessage(ctx, member, &appv1.SendMessageRequest{ChatId: chatID, Text: text, TopicId: topicID, ReplyToSeq: replyTo})
		return r.GetMessage(), err
	}
	alert, err := send("alert", topic.GetId(), 0)
	if err != nil {
		t.Fatal(err)
	}
	general, err := send("general", 0, 0)
	if err != nil {
		t.Fatal(err)
	}

	for name, c := range map[string]struct{ topicID, replyTo, want int64 }{
		"no topic named":          {0, alert.GetSeq(), topic.GetId()},
		"another topic named":     {generalTopicID, alert.GetSeq(), topic.GetId()},
		"a message of General":    {topic.GetId(), general.GetSeq(), generalTopicID},
		"no message answered":     {topic.GetId(), 0, topic.GetId()},
		"no topic and no message": {0, 0, generalTopicID},
	} {
		if m, err := send(name, c.topicID, c.replyTo); err != nil || m.GetTopicId() != c.want {
			t.Errorf("%s: topic = %d (%v), want %d", name, m.GetTopicId(), err, c.want)
		}
	}

	copied, err := h.svc.CopyMessage(ctx, member, &appv1.CopyMessageRequest{FromChatId: chatID, Seq: general.GetSeq(), ToChatId: chatID, ReplyToSeq: alert.GetSeq()})
	if err != nil || copied.GetMessage().GetTopicId() != topic.GetId() {
		t.Errorf("a copy that answers: topic = %d (%v), want %d", copied.GetMessage().GetTopicId(), err, topic.GetId())
	}

	// Naming an open topic is no way into a closed one.
	if _, _, err := h.svc.CloseForumTopic(ctx, admin, chatID, topic.GetId(), true); err != nil {
		t.Fatal(err)
	}
	if _, err := send("closed", generalTopicID, alert.GetSeq()); codeOf(err) != connect.CodePermissionDenied {
		t.Errorf("a reply into a closed topic: %v", err)
	}
}
