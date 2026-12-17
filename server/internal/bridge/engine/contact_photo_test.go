package engine_test

import (
	"context"
	"image/color"
	"testing"

	"app.local/server/internal/bridge"
)

func TestTheAvatarOnAContactCardIsCopiedOntoTheCard(t *testing.T) {
	e := newEnvWithMedia(t, true)
	conv := e.group("g1")
	withPic := e.msg("1", lan, "", 0)
	withPic.Contact = &bridge.Contact{Name: "Minh Tuyến", Phone: "+84 98 1234567", PhotoRef: "person-photo:card:1"}
	e.fake.SetPersonPhoto(withPic.Contact.PhotoRef, jpegOf(t, color.RGBA{B: 200, A: 255}))
	unreadable := e.msg("2", lan, "", 1)
	unreadable.Contact = &bridge.Contact{Name: "Lan", PhotoRef: "person-photo:card:missing"}
	e.fake.SetPersonPhoto(unreadable.Contact.PhotoRef, nil)
	done := e.msg("3", lan, "xong", 2)
	e.fake.AddHistory("g1", withPic, unreadable, done)
	chatID := e.enable(conv, 100)
	e.waitTexts(chatID, []string{"xong"})

	card := e.contentOf(chatID, "1").GetContact()
	if card.GetName() != "Minh Tuyến" || card.GetPhone() != "+84 98 1234567" || card.GetPhoto().GetFileId() == "" {
		t.Fatalf("card = %v", card)
	}
	// The picture is indexed with the message, so it can be downloaded in its context.
	var indexed bool
	if err := e.st.Pool().QueryRow(context.Background(), `
		SELECT EXISTS (SELECT 1 FROM message_files mf JOIN files f ON f.id = mf.file_id
		JOIN external_messages x ON x.chat_id = mf.chat_id AND x.seq = mf.seq
		WHERE mf.chat_id = $1 AND x.external_msg_id = '1' AND f.public_id = $2 AND mf.role = 'preview')`,
		chatID, card.GetPhoto().GetFileId()).Scan(&indexed); err != nil || !indexed {
		t.Fatalf("the card's picture is not indexed with its message (err %v)", err)
	}
	// A picture that cannot be read leaves the card, without one.
	if other := e.contentOf(chatID, "2").GetContact(); other.GetName() != "Lan" || other.GetPhoto() != nil {
		t.Fatalf("card with an unreadable picture = %v", other)
	}
}
