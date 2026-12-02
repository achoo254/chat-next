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
		})
}
