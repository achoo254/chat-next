package telegram

import (
	"strconv"
	"strings"
	"testing"
	"unicode/utf16"

	"app.local/server/internal/bridge"
)

func peopleIDs(n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = strconv.Itoa(1000 + i)
	}
	return out
}

func mentionsIn(ents []bridge.Entity) []bridge.Entity {
	var out []bridge.Entity
	for _, e := range ents {
		if e.Kind == mentionKind {
			out = append(out, e)
		}
	}
	return out
}

func TestAnAllOfAFewPeopleIsOneMessageWithAMarkPerPerson(t *testing.T) {
	text := "@all họp lúc 9h"
	ents := []bridge.Entity{
		{Kind: bridge.KindMentionAll, Offset: 0, Length: 4},
		{Kind: "bold", Offset: 5, Length: 3},
	}
	got, gotEnts, more := expandMentionAll(text, ents, []string{"7", "8"}, mentionAllPerMessage, textMax)
	if want := "@all" + mentionAllMark + mentionAllMark + " họp lúc 9h"; got != want {
		t.Fatalf("text = %q, want %q", got, want)
	}
	if len(more) != 0 {
		t.Fatalf("follow-ups = %d, want none", len(more))
	}
	mentions := mentionsIn(gotEnts)
	if len(mentions) != 2 || mentions[0] != (bridge.Entity{Kind: mentionKind, Offset: 4, Length: 1, Mention: "7"}) ||
		mentions[1] != (bridge.Entity{Kind: mentionKind, Offset: 5, Length: 1, Mention: "8"}) {
		t.Fatalf("mentions = %+v", mentions)
	}
	for _, e := range gotEnts {
		if e.Kind == bridge.KindMentionAll {
			t.Fatal("the @all entity is still there; Telegram has no such kind")
		}
		if e.Kind == "bold" && (e.Offset != 7 || e.Length != 3) {
			t.Fatalf("bold = %+v, want moved past the two marks to 7+3", e)
		}
	}
	units := utf16.Encode([]rune(got))
	if string(utf16.Decode(units[7:10])) != "họp" {
		t.Fatalf("bold no longer covers its word: %q", string(utf16.Decode(units[7:10])))
	}
}

func TestAnAllOfManyPeopleGoesOnInFollowUps(t *testing.T) {
	text, ents, more := expandMentionAll("@all", []bridge.Entity{{Kind: bridge.KindMentionAll, Offset: 0, Length: 4}},
		peopleIDs(250), mentionAllPerMessage, textMax)
	if n := len(mentionsIn(ents)); n != mentionAllPerMessage {
		t.Fatalf("the message mentions %d, want %d", n, mentionAllPerMessage)
	}
	if text != "@all"+strings.Repeat(mentionAllMark, mentionAllPerMessage) {
		t.Fatalf("text has %d units", len(utf16.Encode([]rune(text))))
	}
	// 250 people: 7 in the message, then 243 = 34 follow-ups of 7 and one of 5.
	if len(more) != 35 || len(more[0].Entities) != mentionAllPerMessage || len(more[34].Entities) != 5 {
		t.Fatalf("follow-ups = %d, want 35 (34 of %d and one of 5)", len(more), mentionAllPerMessage)
	}
	seen := map[string]bool{}
	for _, e := range mentionsIn(ents) {
		seen[e.Mention] = true
	}
	for _, b := range more {
		units := utf16.Encode([]rune(b.Text))
		for _, e := range b.Entities {
			if e.Offset+e.Length > len(units) || string(utf16.Decode(units[e.Offset:e.Offset+1])) != mentionAllMark {
				t.Fatalf("follow-up mention %+v is not on a mark", e)
			}
			seen[e.Mention] = true
		}
	}
	if len(seen) != 250 {
		t.Fatalf("%d people mentioned, want all 250 once", len(seen))
	}
}

func TestTheOtherEntitiesOfAMessageLeaveLessRoomForMentions(t *testing.T) {
	ents := []bridge.Entity{{Kind: bridge.KindMentionAll, Offset: 0, Length: 4}}
	for i := range 9 {
		ents = append(ents, bridge.Entity{Kind: "bold", Offset: 5 + i, Length: 1})
	}
	// Five other entities leave room for two mentions of the seven.
	ents = ents[:6]
	_, got, more := expandMentionAll("@all abcde", ents, peopleIDs(10), mentionAllPerMessage, textMax)
	if n := len(mentionsIn(got)); n != 2 {
		t.Fatalf("the message mentions %d, want 2 (7 less its 5 other entities)", n)
	}
	if len(more) != 2 || len(more[0].Entities) != 7 || len(more[1].Entities) != 1 {
		t.Fatalf("follow-ups = %+v, want one of 7 and one of 1", more)
	}
}

func TestAnAllThatDoesNotFitTheTextLimitGoesInFollowUps(t *testing.T) {
	text := "@all " + strings.Repeat("x", textMax-10)
	_, got, more := expandMentionAll(text, []bridge.Entity{{Kind: bridge.KindMentionAll, Offset: 0, Length: 4}},
		peopleIDs(20), mentionAllPerMessage, textMax)
	if n := len(mentionsIn(got)); n != 5 {
		t.Fatalf("the message mentions %d, want the 5 that fit", n)
	}
	// The other 15 go 7, 7 and 1.
	if len(more) != 3 || len(more[0].Entities) != 7 || len(more[2].Entities) != 1 {
		t.Fatalf("follow-ups = %+v, want three of 7, 7 and 1", more)
	}
}

func TestAMessageWithoutAllIsLeftAsItIs(t *testing.T) {
	ents := []bridge.Entity{{Kind: "bold", Offset: 0, Length: 2}}
	text, got, more := expandMentionAll("hi", ents, peopleIDs(3), mentionAllPerMessage, textMax)
	if text != "hi" || len(got) != 1 || got[0] != ents[0] || more != nil {
		t.Fatalf("got %q %+v %+v", text, got, more)
	}
}

func TestAnAllInAGroupNobodyCanBeReadInStaysPlainText(t *testing.T) {
	text, got, more := expandMentionAll("@all", []bridge.Entity{{Kind: bridge.KindMentionAll, Offset: 0, Length: 4}}, nil,
		mentionAllPerMessage, textMax)
	if text != "@all" || len(got) != 0 || more != nil {
		t.Fatalf("got %q %+v %+v", text, got, more)
	}
}
