package engine_test

import (
	"context"
	"fmt"
	"slices"
	"testing"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/bridge"
	"app.local/server/internal/bridge/feature"
	"app.local/server/internal/chat"
)

// forumConv is the conversation g1 as a forum with the General topic and two others.
func (e *env) forumConv() bridge.Conversation {
	c := bridge.Conversation{ID: "g1", Kind: bridge.ConvGroup, Title: "Diễn đàn", Forum: true}
	e.fake.AddConversation(c)
	e.fake.AddTopic("g1", bridge.Topic{ID: "1", Title: "General", General: true})
	e.fake.AddTopic("g1", bridge.Topic{ID: "7", Title: "Hạ tầng", IconColor: 0x6FB9F0, Created: e.at(1)})
	e.fake.AddTopic("g1", bridge.Topic{ID: "9", Title: "Thiết kế", Created: e.at(2)})
	return c
}

func (e *env) inTopic(id string, from bridge.Participant, text, topic string, minutes int) bridge.Message {
	m := e.msg(id, from, text, minutes)
	m.Topic = topic
	return m
}

// topics returns the titles of the chat's topics by Chat topic id.
func (e *env) topics(chatID int64) map[int64]string {
	e.t.Helper()
	rows, err := e.st.Pool().Query(context.Background(), `SELECT id, title FROM forum_topics WHERE chat_id = $1`, chatID)
	if err != nil {
		e.t.Fatal(err)
	}
	defer rows.Close()
	out := map[int64]string{}
	for rows.Next() {
		var id int64
		var title string
		if err := rows.Scan(&id, &title); err != nil {
			e.t.Fatal(err)
		}
		out[id] = title
	}
	return out
}

func (e *env) topicOfText(chatID int64, text string) int64 {
	e.t.Helper()
	var id int64
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT topic_id FROM messages WHERE chat_id = $1 AND text = $2`, chatID, text).Scan(&id); err != nil {
		e.t.Fatalf("topic of %q: %v", text, err)
	}
	return id
}

func TestAForumConversationBecomesAForumChatWithItsTopicsAndMessagesInThem(t *testing.T) {
	e := newEnv(t)
	conv := e.forumConv()
	e.fake.AddHistory("g1",
		e.inTopic("m1", lan, "hạ tầng 1", "7", 1),
		e.inTopic("m2", minh, "thiết kế 1", "9", 2),
		e.inTopic("m3", lan, "chung 1", "1", 3),
		e.inTopic("m4", lan, "không topic", "", 4),
	)
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"hạ tầng 1", "thiết kế 1", "chung 1", "không topic"})
	var forum bool
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT forum FROM chats WHERE id = $1`, chatID).Scan(&forum); err != nil || !forum {
		t.Fatalf("the copy of a forum is a forum = %v (%v)", forum, err)
	}
	got := e.topics(chatID)
	if len(got) != 3 || got[1] != "General" || got[2] != "Hạ tầng" || got[3] != "Thiết kế" {
		t.Fatalf("topics = %v, want General, Hạ tầng and Thiết kế in the order they were opened", got)
	}
	for text, want := range map[string]int64{"hạ tầng 1": 2, "thiết kế 1": 3, "chung 1": 1, "không topic": 1} {
		if id := e.topicOfText(chatID, text); id != want {
			t.Fatalf("%q is in topic %d, want %d", text, id, want)
		}
	}
}

func TestATopicOfTheOtherAppIsMappedToGeneralAndEveryTopicToOneOfChats(t *testing.T) {
	e := newEnv(t)
	conv := e.forumConv()
	chatID := e.enable(conv, 100)
	e.eventually(func() bool { return len(e.topics(chatID)) == 3 }, func() string { return fmt.Sprint(e.topics(chatID)) })
	rows, err := e.st.Pool().Query(context.Background(), `SELECT external_topic_id, topic_id FROM external_topics WHERE account_id = $1 ORDER BY topic_id`, e.account)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var got []string
	for rows.Next() {
		var ext string
		var id int64
		if err := rows.Scan(&ext, &id); err != nil {
			t.Fatal(err)
		}
		got = append(got, fmt.Sprintf("%s>%d", ext, id))
	}
	if fmt.Sprint(got) != "[1>1 7>2 9>3]" {
		t.Fatalf("mapping = %v, want 1>1 7>2 9>3 (General is the chat's own General)", got)
	}
}

func TestALiveMessageOfANewTopicOpensItWithItsNameOrAPlainOne(t *testing.T) {
	e := newEnv(t)
	conv := e.forumConv()
	chatID := e.enable(conv, 100)
	e.eventually(func() bool { return len(e.topics(chatID)) == 3 }, func() string { return fmt.Sprint(e.topics(chatID)) })
	e.fake.AddTopic("g1", bridge.Topic{ID: "11", Title: "Mới mở", Created: e.at(10)})
	m1 := e.inTopic("n1", lan, "vào topic mới", "11", 10)
	e.fake.Push(bridge.Event{Message: &m1})
	m2 := e.inTopic("n2", lan, "vào topic không ai liệt kê", "12", 11)
	e.fake.Push(bridge.Event{Message: &m2})
	e.waitTexts(chatID, []string{"vào topic mới", "vào topic không ai liệt kê"})
	titles := e.topics(chatID)
	if titles[4] != "Mới mở" || titles[5] != "Topic 12" {
		t.Fatalf("topics = %v, want 4 = Mới mở (named by the list) and 5 = Topic 12 (listed nowhere)", titles)
	}
	if e.topicOfText(chatID, "vào topic mới") != 4 || e.topicOfText(chatID, "vào topic không ai liệt kê") != 5 {
		t.Fatal("the messages are not in the topics that were opened for them")
	}
}

func TestATopicChangeIsAppliedAndAnUnknownTopicIsOpened(t *testing.T) {
	e := newEnv(t)
	conv := e.forumConv()
	chatID := e.enable(conv, 100)
	e.eventually(func() bool { return len(e.topics(chatID)) == 3 }, func() string { return fmt.Sprint(e.topics(chatID)) })
	e.fake.Push(bridge.Event{Topic: &bridge.TopicChange{Conversation: "g1", Topic: bridge.Topic{ID: "7", Title: "Hạ tầng (đổi tên)", IconColor: 0xFF93B2, Closed: true}}})
	e.fake.Push(bridge.Event{Topic: &bridge.TopicChange{Conversation: "g1", Topic: bridge.Topic{ID: "13", Title: "Vừa tạo", Created: e.at(20)}}})
	e.eventually(func() bool {
		return e.topics(chatID)[2] == "Hạ tầng (đổi tên)" && e.topics(chatID)[4] == "Vừa tạo"
	},
		func() string { return fmt.Sprint(e.topics(chatID)) })
	var closed bool
	var color int
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT closed, icon_color FROM forum_topics WHERE chat_id = $1 AND id = 2`, chatID).Scan(&closed, &color); err != nil || !closed || color != 0xFF93B2 {
		t.Fatalf("topic 2 closed=%v colour=%x (%v), want closed with the new colour", closed, color, err)
	}
}

func TestAChatThatHoldsNoMoreTopicsKeepsSyncingWithTheRestInGeneral(t *testing.T) {
	e := newEnv(t)
	conv := e.forumConv()
	chatID := e.enable(conv, 100)
	e.eventually(func() bool { return len(e.topics(chatID)) == 3 }, func() string { return fmt.Sprint(e.topics(chatID)) })
	if _, err := e.st.Pool().Exec(context.Background(), `UPDATE chats SET last_topic_id = 1000 WHERE id = $1`, chatID); err != nil {
		t.Fatal(err)
	}
	e.fake.AddTopic("g1", bridge.Topic{ID: "20", Title: "Topic de trop", Created: e.at(30)})
	over := e.inTopic("o1", lan, "tin của topic thừa", "20", 30)
	e.fake.Push(bridge.Event{Message: &over})
	fine := e.inTopic("o2", lan, "tin của topic có sẵn", "7", 31)
	e.fake.Push(bridge.Event{Message: &fine})
	e.waitTexts(chatID, []string{"tin của topic thừa", "tin của topic có sẵn"})
	if e.topicOfText(chatID, "tin của topic thừa") != 1 || e.topicOfText(chatID, "tin của topic có sẵn") != 2 {
		t.Fatalf("topics of the messages = %d and %d, want General for the one that did not fit and 2 for the other",
			e.topicOfText(chatID, "tin của topic thừa"), e.topicOfText(chatID, "tin của topic có sẵn"))
	}
}

func TestAForumOfAnAppThatDoesNotReadTopicsIsAFlatGroupAsBefore(t *testing.T) {
	e := newEnv(t)
	e.adapter = readOnlyApp{e.fake}
	conv := e.forumConv()
	e.fake.AddHistory("g1", e.inTopic("m1", lan, "một", "7", 1), e.inTopic("m2", lan, "hai", "9", 2))
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"một", "hai"})
	var forum bool
	var mapped int
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT forum, (SELECT count(*) FROM external_topics) FROM chats WHERE id = $1`, chatID).Scan(&forum, &mapped); err != nil || forum || mapped != 0 {
		t.Fatalf("forum=%v mapped=%d (%v), want a flat group with no topic mapping", forum, mapped, err)
	}
}

func TestAMessageWrittenInATopicGoesIntoThatTopicOfTheOtherApp(t *testing.T) {
	e := newEnv(t)
	conv := e.forumConv()
	chatID := e.enable(conv, 100)
	e.eventually(func() bool { return len(e.topics(chatID)) == 3 }, func() string { return fmt.Sprint(e.topics(chatID)) })
	ctx := context.Background()
	if err := e.chat.SetImportedDirection(ctx, e.owner, chatID, chat.DirectionBoth); err != nil {
		t.Fatal(err)
	}
	send := func(text string, topic int64) int64 {
		r, err := e.chat.SendMessage(ctx, e.owner, &appv1.SendMessageRequest{ChatId: chatID, Text: text, TopicId: topic})
		if err != nil {
			t.Fatal(err)
		}
		return r.GetMessage().GetSeq()
	}
	infra, general := send("gửi vào Hạ tầng", 2), send("gửi vào General", 0)
	e.waitOutbox(chatID, infra, "send", "sent")
	e.waitOutbox(chatID, general, "send", "sent")
	sent := e.fake.Sent()
	if len(sent) != 2 || sent[0].Topic != "7" || sent[1].Topic != "1" {
		t.Fatalf("sent = %+v, want the first into topic 7 and the second into General (1)", sent)
	}
	// A Chat topic with no topic behind it in the other app is refused, not guessed.
	if _, err := e.st.Pool().Exec(ctx, `INSERT INTO forum_topics (chat_id, id, title, creator_id) VALUES ($1, 5, 'mồ côi', $2)`, chatID, e.owner); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.Pool().Exec(ctx, `UPDATE chats SET last_topic_id = 5 WHERE id = $1`, chatID); err != nil {
		t.Fatal(err)
	}
	orphan := send("topic mồ côi", 5)
	after := send("vẫn đi sau đó", 3)
	e.waitOutbox(chatID, orphan, "send", "failed")
	e.waitOutbox(chatID, after, "send", "sent")
	var reason string
	if err := e.st.Pool().QueryRow(ctx, `SELECT last_error FROM external_outbox WHERE chat_id = $1 AND seq = $2`, chatID, orphan).Scan(&reason); err != nil || reason == "" {
		t.Fatalf("reason = %q (%v), want one that says the topic is unmapped", reason, err)
	}
	if last := e.fake.Sent(); last[len(last)-1].Topic != "9" {
		t.Fatalf("the message after the refused one went into topic %q, want 9", last[len(last)-1].Topic)
	}
}

func TestAReplyWithNoTopicStaysInTheTopicOfTheMessageAnsweredOnBothSides(t *testing.T) {
	e := newEnv(t)
	conv := e.forumConv()
	e.fake.AddHistory("g1", e.inTopic("m1", lan, "chốt lịch họp", "7", 3))
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"chốt lịch họp"})
	ctx := context.Background()
	if err := e.chat.SetImportedDirection(ctx, e.owner, chatID, chat.DirectionBoth); err != nil {
		t.Fatal(err)
	}
	var asked int64
	if err := e.st.Pool().QueryRow(ctx, `SELECT seq FROM messages WHERE chat_id = $1 AND text = 'chốt lịch họp'`, chatID).Scan(&asked); err != nil {
		t.Fatal(err)
	}
	// An AI tool or the inbox answers without naming the topic.
	r, err := e.chat.SendMessage(ctx, e.owner, &appv1.SendMessageRequest{ChatId: chatID, Text: "9 giờ nhé", ReplyToSeq: asked})
	if err != nil {
		t.Fatal(err)
	}
	e.waitOutbox(chatID, r.GetMessage().GetSeq(), "send", "sent")
	sent := e.fake.Sent()
	if len(sent) != 1 || sent[0].Topic != "7" || sent[0].ReplyTo != "m1" {
		t.Fatalf("sent = %+v, want a reply to m1 in topic 7", sent)
	}
	if got, want := e.topicOfText(chatID, "9 giờ nhé"), e.topicOfText(chatID, "chốt lịch họp"); got != want {
		t.Fatalf("the reply is in topic %d of Chat, the message answered in %d", got, want)
	}
}

func TestTheConversationListSaysWhichForumsAreSplitIntoTopics(t *testing.T) {
	ctx := context.Background()
	split := newEnv(t)
	conv := split.forumConv()
	eng := split.start()
	if _, err := eng.EnableChat(ctx, split.account, conv, 100); err != nil {
		t.Fatal(err)
	}
	list, err := eng.Conversations(ctx, split.owner, split.account)
	if err != nil || len(list) != 1 || !list[0].Forum || !list[0].TopicsSplit || list[0].ChatID == 0 {
		t.Fatalf("list = %+v, %v; want a forum whose copy is split into topics", list, err)
	}
	accounts, err := eng.Accounts(ctx, split.owner)
	if err != nil || len(accounts) != 1 || len(accounts[0].Chats) != 1 || !accounts[0].Chats[0].TopicsSplit {
		t.Fatalf("accounts = %+v, %v; want the synced chat to say it is split", accounts, err)
	}

	flat := newEnv(t)
	flat.adapter = readOnlyApp{flat.fake}
	conv = flat.forumConv()
	engFlat := flat.start()
	if _, err := engFlat.EnableChat(ctx, flat.account, conv, 100); err != nil {
		t.Fatal(err)
	}
	list, err = engFlat.Conversations(ctx, flat.owner, flat.account)
	if err != nil || len(list) != 1 || !list[0].Forum || list[0].TopicsSplit {
		t.Fatalf("list = %+v, %v; want a forum whose copy is flat (the app does not read topics)", list, err)
	}
}

func (e *env) topicState(chatID int64, topic int64) (title string, closed bool) {
	e.t.Helper()
	if err := e.st.Pool().QueryRow(context.Background(), `SELECT title, closed FROM forum_topics WHERE chat_id = $1 AND id = $2`, chatID, topic).Scan(&title, &closed); err != nil {
		e.t.Fatal(err)
	}
	return
}

func (e *env) twoWayForum() (int64, int64) {
	e.t.Helper()
	conv := e.forumConv()
	e.fake.AddHistory("g1", e.inTopic("m1", lan, "tin 1", "7", 1))
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"tin 1"})
	e.eventually(func() bool { return e.backfillDone(chatID) }, func() string { return "backfill not done" })
	if err := e.chat.SetImportedDirection(context.Background(), e.owner, chatID, chat.DirectionBoth); err != nil {
		e.t.Fatal(err)
	}
	return chatID, e.topicIDByTitle(chatID, "Hạ tầng")
}

func TestRenamingAndClosingATopicInChatReachTheOtherAppAndStayThere(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	chatID, topic := e.twoWayForum()
	title := "Hạ tầng mới"
	if _, _, err := e.chat.EditForumTopic(ctx, e.owner, &appv1.EditForumTopicRequest{ChatId: chatID, TopicId: topic, Title: &title}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := e.chat.CloseForumTopic(ctx, e.owner, chatID, topic, true); err != nil {
		t.Fatal(err)
	}
	e.eventually(func() bool { return len(e.fake.TopicEdits()) >= 1 }, func() string { return "nothing reached the other app" })
	e.waitOutbox(chatID, topic, "set_topic", "sent")
	if got := e.fake.TopicEdits(); got[len(got)-1] != "g1:7:Hạ tầng mới:true" {
		t.Fatalf("the other app's last edit = %v, want the new name and closed", got)
	}
	time.Sleep(300 * time.Millisecond)
	if got, closed := e.topicState(chatID, topic); got != "Hạ tầng mới" || !closed {
		t.Fatalf("Chat has %q closed=%v after the other app took it", got, closed)
	}
}

func TestATopicChangeTheOtherAppRefusesIsPutBackToWhatItHas(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	chatID, topic := e.twoWayForum()
	e.fake.FailPin(fmt.Errorf("%w: CHAT_ADMIN_REQUIRED", bridge.ErrNotAllowed))
	title := "Không được đổi"
	if _, _, err := e.chat.EditForumTopic(ctx, e.owner, &appv1.EditForumTopicRequest{ChatId: chatID, TopicId: topic, Title: &title}); err != nil {
		t.Fatal(err)
	}
	e.waitOutbox(chatID, topic, "set_topic", "failed")
	e.eventually(func() bool { got, _ := e.topicState(chatID, topic); return got == "Hạ tầng" }, func() string { got, _ := e.topicState(chatID, topic); return "topic is " + got })
}

func TestARenameOfATopicWithTopicsSwitchedOffStaysInChatOnly(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	chatID, topic := e.twoWayForum()
	if err := e.engine().SetFeature(ctx, e.owner, e.account, "g1", feature.Topics, feature.In); err != nil {
		t.Fatal(err)
	}
	title := "Chỉ ở Chat"
	if _, _, err := e.chat.EditForumTopic(ctx, e.owner, &appv1.EditForumTopicRequest{ChatId: chatID, TopicId: topic, Title: &title}); err == nil {
		t.Fatal("a topic of a chat that only receives its topics was renamed from Chat")
	}
}

// topicReadOf is the owner's read position of a topic of the chat (0 when none).
func (e *env) topicReadOf(chatID, topicID int64) int64 {
	e.t.Helper()
	var seq int64
	if err := e.st.Pool().QueryRow(context.Background(), `
		SELECT coalesce(max(read_inbox_max_seq), 0) FROM chat_read_states WHERE chat_id = $1 AND user_id = $2 AND topic_id = $3`,
		chatID, e.owner, topicID).Scan(&seq); err != nil {
		e.t.Fatal(err)
	}
	return seq
}

func TestATopicReadInChatIsReadThereAndOneReadThereIsReadInChat(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	conv := e.forumConv()
	e.fake.AddHistory("g1", e.inTopic("11", lan, "tin 1", "7", 1), e.inTopic("12", lan, "tin 2", "7", 2), e.inTopic("13", lan, "tin 3", "9", 3))
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"tin 1", "tin 2", "tin 3"})
	e.eventually(func() bool { return e.backfillDone(chatID) }, func() string { return "backfill not done" })
	if err := e.chat.SetImportedDirection(ctx, e.owner, chatID, chat.DirectionBoth); err != nil {
		t.Fatal(err)
	}
	infra, design := e.topicIDByTitle(chatID, "Hạ tầng"), e.topicIDByTitle(chatID, "Thiết kế")
	// Reading one topic in Chat reads that topic of the other app, up to its message.
	if _, err := e.chat.ReadHistory(ctx, e.owner, chatID, e.seqOf(chatID, "12"), infra); err != nil {
		t.Fatal(err)
	}
	e.eventually(func() bool { return slices.Contains(e.fake.MarkReads(), "g1/7:12") },
		func() string { return fmt.Sprintf("reads sent: %v", e.fake.MarkReads()) })
	// The other topic read on another device of the other app is read in Chat.
	e.fake.Push(bridge.Event{Seen: &bridge.Seen{Conversation: "g1", MaxID: "13", Topic: "9"}})
	want := e.seqOf(chatID, "13")
	e.eventually(func() bool { return e.topicReadOf(chatID, design) == want },
		func() string { return fmt.Sprintf("topic read at %d, want %d", e.topicReadOf(chatID, design), want) })
}
