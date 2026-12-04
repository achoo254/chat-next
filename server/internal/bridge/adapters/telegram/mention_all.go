package telegram

import (
	"context"
	"strings"
	"unicode/utf16"

	"app.local/server/internal/bridge"
	"github.com/gotd/td/tg"
)

// Telegram has no mention of everyone. Chat's "@all" goes there as the text
// "@all" followed by one invisible character per member, each a mention of that
// member by id: the message reads "@all" and every member is mentioned. Telegram
// keeps one mention per range (several over the same "@all" collapse to one), so
// each member needs a character of their own. Tried on Telegram on 2026-12-03:
// mentions on U+200B are kept, and a message kept 99 of them.

const (
	// mentionAllPerMessage is how many members one message mentions; the rest go
	// in follow-up messages. 99 was kept in a small group, but a larger group's
	// "@all" did not tag everyone, so a message carries 7 (what the working group
	// sends) until a higher number is shown to hold there.
	mentionAllPerMessage = 7
	// mentionAllMark is the invisible character a member's mention lies on.
	mentionAllMark = "\u200b"
	// mentionAllText is the visible text of a follow-up message.
	mentionAllText = "@all"
)

// mentionAllBatch is one message of an "@all": its text and entities.
type mentionAllBatch struct {
	Text     string
	Entities []bridge.Entity
}

// expandMentionAll turns the first "@all" of a message into mentions of people
// (participant ids), within perMessage mentions and textLimit UTF-16 units per
// message. The message itself carries as many as fit after its "@all"; the
// others go in the follow-up batches, "@all" again with their marks. Other
// "@all" entities are dropped (Chat allows one). Without an "@all" the message
// is returned as it is.
func expandMentionAll(text string, ents []bridge.Entity, people []string, perMessage, textLimit int) (string, []bridge.Entity, []mentionAllBatch) {
	at := -1
	var rest []bridge.Entity
	for i, e := range ents {
		if e.Kind == bridge.KindMentionAll {
			if at < 0 {
				at = i
			}
			continue
		}
		rest = append(rest, e)
	}
	if at < 0 {
		return text, ents, nil
	}
	units := utf16.Encode([]rune(text))
	end := min(max(ents[at].Offset+ents[at].Length, 0), len(units))
	room := min(len(people), perMessage-len(rest), textLimit-len(units))
	room = max(room, 0)

	marks := utf16.Encode([]rune(strings.Repeat(mentionAllMark, room)))
	out := make([]bridge.Entity, 0, len(rest)+room)
	for _, e := range rest {
		switch {
		case e.Offset >= end:
			e.Offset += len(marks)
		case e.Offset+e.Length > end:
			e.Length += len(marks) // a style over the "@all" covers its marks too
		}
		out = append(out, e)
	}
	for i := range room {
		out = append(out, bridge.Entity{Kind: mentionKind, Offset: end + i, Length: 1, Mention: people[i]})
	}
	joined := make([]uint16, 0, len(units)+len(marks))
	joined = append(joined, units[:end]...)
	joined = append(joined, marks...)
	joined = append(joined, units[end:]...)

	var batches []mentionAllBatch
	for left := people[room:]; len(left) > 0; {
		n := min(len(left), perMessage)
		b := mentionAllBatch{Text: mentionAllText + strings.Repeat(mentionAllMark, n)}
		for i := range n {
			b.Entities = append(b.Entities, bridge.Entity{Kind: mentionKind, Offset: len(mentionAllText) + i, Length: 1, Mention: left[i]})
		}
		batches = append(batches, b)
		left = left[n:]
	}
	return string(utf16.Decode(joined)), out, batches
}

// mentionKind is the bridge.Entity kind of a mention of a person by id.
const mentionKind = "mention"

// mentionAllPeople lists the people an "@all" of the group peer mentions: its
// members other than the account itself, bots included (a bot is a member the
// group's other people can see mentioned), whose access hash is now known. A
// group that does not show its members gives none.
func (c *conn) mentionAllPeople(ctx context.Context, peer tg.InputPeerClass) ([]string, error) {
	members, _, err := c.listMembers(ctx, peer)
	if err != nil {
		return nil, err
	}
	var out []string
	for _, m := range members {
		if m.Participant.IsSelf {
			continue
		}
		if _, err := c.inputUser(m.Participant.ID); err != nil {
			continue
		}
		out = append(out, m.Participant.ID)
	}
	return out, nil
}

// hasMentionAll reports an "@all" among ents.
func hasMentionAll(ents []bridge.Entity) bool {
	for _, e := range ents {
		if e.Kind == bridge.KindMentionAll {
			return true
		}
	}
	return false
}
