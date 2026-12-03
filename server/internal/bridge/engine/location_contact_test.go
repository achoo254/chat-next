package engine_test

import (
	"context"
	"fmt"
	"testing"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/bridge"
	"google.golang.org/protobuf/proto"
)

// contentOf is the content Chat stores for the copy of the other app's message ext.
func (e *env) contentOf(chatID int64, ext string) *appv1.Message {
	e.t.Helper()
	var raw []byte
	if err := e.st.Pool().QueryRow(context.Background(), `
		SELECT m.content FROM messages m JOIN external_messages x ON x.chat_id = m.chat_id AND x.seq = m.seq
		WHERE m.chat_id = $1 AND x.external_msg_id = $2`, chatID, ext).Scan(&raw); err != nil {
		e.t.Fatal(err)
	}
	var m appv1.Message
	if err := proto.Unmarshal(raw, &m); err != nil {
		e.t.Fatal(err)
	}
	return &m
}

func TestSharedPlacesAndContactsComeAsCardsAndALiveLocationMovesWithItsEdits(t *testing.T) {
	e := newEnv(t)
	conv := e.group("g1")
	venue := e.msg("1", lan, "gặp ở đây nhé", 0)
	venue.Location = &bridge.Location{Lat: 21.0285, Long: 105.8542, Title: "Hồ Gươm", Address: "Hoàn Kiếm, Hà Nội"}
	live := e.msg("2", lan, "", 1)
	live.Location = &bridge.Location{Lat: 10.7769, Long: 106.7009}
	contact := e.msg("3", lan, "", 2)
	contact.Contact = &bridge.Contact{Name: "Lan Nguyễn", Phone: "+84 912 345 678"}
	broken := e.msg("4", lan, "", 3)
	broken.Location = &bridge.Location{Lat: 200, Long: 0}
	e.fake.AddHistory("g1", venue, live, contact, broken)
	chatID := e.enable(conv, 100)
	// No label for a card Chat shows (only the caption, if any, is text); one
	// Chat cannot keep still says what it was.
	e.waitTexts(chatID, []string{"gặp ở đây nhé", "[Vị trí]"})

	want := &appv1.Location{Latitude: 21.0285, Longitude: 105.8542, Title: "Hồ Gươm", Address: "Hoàn Kiếm, Hà Nội"}
	if got := e.contentOf(chatID, "1").GetLocation(); !proto.Equal(got, want) {
		t.Fatalf("venue = %v, want %v", got, want)
	}
	wantContact := &appv1.SharedContact{Name: "Lan Nguyễn", Phone: "+84 912 345 678"}
	if got := e.contentOf(chatID, "3").GetContact(); !proto.Equal(got, wantContact) {
		t.Fatalf("contact = %v, want %v", got, wantContact)
	}
	if got := e.contentOf(chatID, "4").GetLocation(); got != nil {
		t.Fatalf("a point off the map was kept: %v", got)
	}

	// The live location moves in the other app: the copy's point follows.
	moved := e.msg("2", lan, "", 1)
	moved.Location = &bridge.Location{Lat: 10.78, Long: 106.71}
	moved.Version = 2
	e.fake.Push(bridge.Event{Edit: &bridge.Edit{Message: moved}})
	wantMoved := &appv1.Location{Latitude: 10.78, Longitude: 106.71}
	e.eventually(func() bool { return proto.Equal(e.contentOf(chatID, "2").GetLocation(), wantMoved) },
		func() string {
			return fmt.Sprintf("live location = %v, want %v", e.contentOf(chatID, "2").GetLocation(), wantMoved)
		}) // A new point is not an edit of what the message says.
	var edited bool
	if err := e.st.Pool().QueryRow(context.Background(), `
		SELECT m.edit_date IS NOT NULL FROM messages m JOIN external_messages x ON x.chat_id = m.chat_id AND x.seq = m.seq
		WHERE m.chat_id = $1 AND x.external_msg_id = '2'`, chatID).Scan(&edited); err != nil || edited {
		t.Fatalf("a live location's move marked it edited (err %v)", err)
	}
}

func TestASharedPlaceCopiedIntoASyncedChatGoesOutAsTextWithAMapLink(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	to := e.twoWay()
	e.eventually(func() bool { return e.backfillDone(to) }, func() string { return "backfill not done" })
	venue := e.msg("m3", lan, "", 3)
	venue.Location = &bridge.Location{Lat: 21.0285, Long: 105.8542, Title: "Hồ Gươm", Address: "Hoàn Kiếm"}
	e.fake.Push(bridge.Event{Message: &venue})
	e.eventually(func() bool {
		var n int
		err := e.st.Pool().QueryRow(ctx, `SELECT count(*) FROM external_messages WHERE chat_id = $1 AND external_msg_id = 'm3'`, to).Scan(&n)
		return err == nil && n == 1
	}, func() string { return "venue not imported" })
	if e.contentOf(to, "m3").GetLocation() == nil {
		t.Fatal("venue imported without its place")
	}

	// Through a chat only Chat has, so the copy is not a native forward of the app's own message.
	g, err := e.chat.CreateGroup(ctx, e.owner, "Chỉ ở Chat", nil, false)
	if err != nil {
		t.Fatal(err)
	}
	mid := g.GetChat().GetId()
	if _, err := e.chat.ForwardMessages(ctx, e.owner, &appv1.ForwardMessagesRequest{FromChatId: to, Seqs: []int64{e.seqOf(to, "m3")}, ToChatId: mid, RandomIds: []int64{9}}); err != nil {
		t.Fatal(err)
	}
	if _, err := e.chat.ForwardMessages(ctx, e.owner, &appv1.ForwardMessagesRequest{FromChatId: mid, Seqs: []int64{e.lastSeq(mid)}, ToChatId: to, RandomIds: []int64{10}}); err != nil {
		t.Fatal(err)
	}
	e.eventually(func() bool { return len(e.fake.Sent()) == 1 }, func() string { return fmt.Sprint(e.fake.Sent()) })
	want := "📍 Hồ Gươm, Hoàn Kiếm\nhttps://www.openstreetmap.org/?mlat=21.028500&mlon=105.854200#map=16/21.028500/105.854200"
	if got := e.fake.Sent()[0].Text; got != want {
		t.Fatalf("sent text = %q, want %q", got, want)
	}
	copySeq := e.lastSeq(to)
	e.waitOutbox(to, copySeq, "send", "sent")

	// Telegram has no caption on a place: Chat does not edit one either.
	if _, err := e.chat.EditMessage(ctx, e.owner, &appv1.EditMessageRequest{ChatId: to, Seq: copySeq, Text: "chú thích"}); err == nil {
		t.Fatal("a shared place was edited")
	}

	// An edit of the copy in the other app brings the written-out card back as text:
	// that part is the card, so Chat's message keeps no text.
	var ext string
	if err := e.st.Pool().QueryRow(ctx, `SELECT external_msg_id FROM external_messages WHERE chat_id = $1 AND seq = $2`, to, copySeq).Scan(&ext); err != nil {
		t.Fatal(err)
	}
	echo := bridge.Message{Conversation: "g1", ID: ext, From: bridge.Participant{ID: "self", IsSelf: true}, Text: want, Date: e.at(5), Version: 2}
	e.fake.Push(bridge.Event{Edit: &bridge.Edit{Message: echo}})
	again := e.msg("m4", lan, "sau sửa", 6)
	e.fake.Push(bridge.Event{Message: &again})
	// Edits apply in order, so once the next message is in, the echo was taken:
	// the copy still has no text.
	e.waitTexts(to, []string{"tin 1", "tin 2", "sau sửa"})
}
