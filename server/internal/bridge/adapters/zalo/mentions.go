package zalo

import (
	"strings"
	"unicode/utf16"

	"app.local/server/internal/bridge"
)

// Mentions of a group message. Zalo names a mention by the person's Zalo id and where the name
// is in the text, in UTF-16 code units (JavaScript string indexes), as Chat's entities count;
// "-1" is a mention of everyone, Chat's "@all" (bridge.KindMentionAll). Zalo has mentions
// only in groups.

// mentionEveryone is the id of a mention of everyone.
const mentionEveryone = "-1"

// withMentions turns the mentions of a group message into mention entities, and names the
// people they point at (Message.Mentioned) under the text of the mention, without its "@",
// so Chat knows someone who has not written. ownerUID is the signed-in account: a mention of
// it is one of the owner. A mention outside the text is dropped.
func withMentions(m *bridge.Message, ev wireEvent, ownerUID string) {
	// Only a text message's text is Zalo's own: a link card or a label is written by the adapter,
	// where the places of the mentions mean nothing.
	if len(ev.Mentions) == 0 || m.Text == "" || string(ev.MsgType) != msgTypeText {
		return
	}
	units := utf16.Encode([]rune(m.Text))
	named := map[string]bool{}
	for _, mw := range ev.Mentions {
		uid := string(mw.UID)
		if mw.Pos < 0 || mw.Len <= 0 || mw.Pos+mw.Len > len(units) {
			continue
		}
		if uid == mentionEveryone {
			m.Entities = append(m.Entities, bridge.Entity{Kind: bridge.KindMentionAll, Offset: mw.Pos, Length: mw.Len})
			continue
		}
		if !accountUID.MatchString(uid) {
			continue
		}
		m.Entities = append(m.Entities, bridge.Entity{Kind: "mention", Offset: mw.Pos, Length: mw.Len, Mention: uid})
		if named[uid] {
			continue
		}
		named[uid] = true
		if uid == ownerUID {
			m.Mentioned = append(m.Mentioned, bridge.Participant{ID: uid, IsSelf: true})
			continue
		}
		name := strings.TrimSpace(strings.TrimPrefix(string(utf16.Decode(units[mw.Pos:mw.Pos+mw.Len])), "@"))
		if name == "" {
			name = "Zalo " + uid
		}
		m.Mentioned = append(m.Mentioned, bridge.Participant{ID: uid, Name: name, NameUnknown: true})
	}
}

// outMentions are the mentions of a text Chat sends into a group, for the send command: each
// points at a Zalo person and lies within the text. Elsewhere (a 1-1 chat) there are none.
func outMentions(m bridge.OutMessage) []mentionWire {
	if _, group, ok := target(m.Conversation); !ok || !group {
		return nil
	}
	n := len(utf16.Encode([]rune(m.Text)))
	var out []mentionWire
	for _, e := range m.Entities {
		if e.Offset < 0 || e.Length <= 0 || e.Offset+e.Length > n {
			continue
		}
		switch {
		case e.Kind == bridge.KindMentionAll:
			out = append(out, mentionWire{UID: mentionEveryone, Pos: e.Offset, Len: e.Length})
		case e.Kind == "mention" && accountUID.MatchString(e.Mention):
			out = append(out, mentionWire{UID: looseString(e.Mention), Pos: e.Offset, Len: e.Length})
		}
	}
	return out
}
