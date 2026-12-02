package telegram

import (
	"testing"

	"app.local/server/internal/bridge"
	"github.com/gotd/td/tg"
)

// groupMessage is a group message with the given text and entities.
func groupMessage(text string, ents ...tg.MessageEntityClass) *tg.Message {
	return &tg.Message{ID: 1, PeerID: &tg.PeerChannel{ChannelID: 55}, FromID: &tg.PeerUser{UserID: 8}, Message: text, Entities: ents}
}

func TestTypedUsernameOfTheOwnerIsAMentionOfThem(t *testing.T) {
	b := book()
	b.selfUsernames = []string{"Owner_TG"}
	// "chào " is 5 UTF-16 units; "@owner_tg" is 9.
	in, ok := b.mapMessage(groupMessage("chào @owner_tg nhé",
		&tg.MessageEntityBold{Offset: 0, Length: 4},
		&tg.MessageEntityMention{Offset: 5, Length: 9}), selfID)
	if !ok {
		t.Fatal("not mapped")
	}
	if len(in.Entities) != 2 || in.Entities[1] != (bridge.Entity{Kind: "mention", Offset: 5, Length: 9, Mention: "100"}) {
		t.Fatalf("entities = %+v", in.Entities)
	}
	if len(in.Mentioned) != 1 || in.Mentioned[0] != (bridge.Participant{ID: "100", IsSelf: true}) {
		t.Fatalf("mentioned = %+v", in.Mentioned)
	}
}

func TestTypedUsernameOfAPersonSentAlongPointsAtThem(t *testing.T) {
	in, _ := book().mapMessage(groupMessage("@BAO_test xem", &tg.MessageEntityMention{Offset: 0, Length: 9}), selfID)
	if len(in.Entities) != 1 || in.Entities[0].Mention != "7" {
		t.Fatalf("entities = %+v", in.Entities)
	}
	if len(in.Mentioned) != 1 || in.Mentioned[0].ID != "7" || in.Mentioned[0].Name != "Anh Bảo" || in.Mentioned[0].IsSelf {
		t.Fatalf("mentioned = %+v", in.Mentioned)
	}
}

func TestTypedUsernameMatchesAnActiveCollectibleUsername(t *testing.T) {
	b := book()
	b.add([]tg.UserClass{&tg.User{ID: 11, FirstName: "Lan", Usernames: []tg.Username{
		{Username: "old_lan", Active: false}, {Username: "lan_nft", Active: true}}}}, nil)
	in, _ := b.mapMessage(groupMessage("@lan_nft @old_lan",
		&tg.MessageEntityMention{Offset: 0, Length: 8},
		&tg.MessageEntityMention{Offset: 9, Length: 8}), selfID)
	if len(in.Entities) != 1 || in.Entities[0].Mention != "11" {
		t.Fatalf("an inactive username must not resolve: %+v", in.Entities)
	}
}

func TestUnknownTypedUsernameStaysPlainText(t *testing.T) {
	in, _ := book().mapMessage(groupMessage("@someone_else hi", &tg.MessageEntityMention{Offset: 0, Length: 13}), selfID)
	if len(in.Entities) != 0 || len(in.Mentioned) != 0 {
		t.Fatalf("entities = %+v mentioned = %+v", in.Entities, in.Mentioned)
	}
}

func TestAtSignInTextWithoutAMentionEntityIsNotAMention(t *testing.T) {
	b := book()
	b.selfUsernames = []string{"owner_tg"}
	in, _ := b.mapMessage(groupMessage("mail me at x@owner_tg"), selfID)
	if len(in.Entities) != 0 || len(in.Mentioned) != 0 {
		t.Fatalf("entities = %+v mentioned = %+v", in.Entities, in.Mentioned)
	}
}

func TestMentionEntityOutsideTheTextIsDropped(t *testing.T) {
	in, _ := book().mapMessage(groupMessage("@bao_test", &tg.MessageEntityMention{Offset: 3, Length: 9}), selfID)
	if len(in.Entities) != 0 {
		t.Fatalf("entities = %+v", in.Entities)
	}
}

func TestMentionByIdNamesThePersonOnce(t *testing.T) {
	in, _ := book().mapMessage(groupMessage("Bảo @bao_test",
		&tg.MessageEntityMentionName{Offset: 0, Length: 3, UserID: 7},
		&tg.MessageEntityMention{Offset: 4, Length: 9}), selfID)
	if len(in.Entities) != 2 || in.Entities[0].Mention != "7" || in.Entities[1].Mention != "7" {
		t.Fatalf("entities = %+v", in.Entities)
	}
	if len(in.Mentioned) != 1 || in.Mentioned[0].ID != "7" {
		t.Fatalf("mentioned = %+v", in.Mentioned)
	}
}
