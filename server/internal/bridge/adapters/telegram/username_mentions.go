package telegram

import (
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"

	"app.local/server/internal/bridge"
	"github.com/gotd/td/tg"
)

// Mentions in a message's text. Telegram marks two kinds: one that names the person by
// id (someone picked from the list, or without a username), and a typed "@username",
// which carries only the text. A username is matched only against the people Telegram
// sent along with the message and the owner's own usernames: a username can change
// hands, so one Telegram did not vouch for here stays plain text rather than point at a
// person who may not be the one meant. Offsets are UTF-16 code units, as Chat counts.

// mentionsOf adds to entities a mention for each typed "@username" that names a known
// person, keeping entities ordered by offset, and lists the people the mentions point
// at (bridge.Message.Mentioned) so Chat knows someone who has not written there yet.
func (b *peerBook) mentionsOf(text string, ents []tg.MessageEntityClass, entities []bridge.Entity, self int64) ([]bridge.Entity, []bridge.Participant) {
	var units []uint16
	added := false
	named := map[int64]bool{}
	var people []bridge.Participant
	point := func(id int64) {
		if named[id] {
			return
		}
		named[id] = true
		if id == self {
			people = append(people, bridge.Participant{ID: strconv.FormatInt(id, 10), IsSelf: true})
		} else if u := b.users[id]; u != nil {
			people = append(people, participantUser(u, self))
		}
	}
	for _, e := range ents {
		switch v := e.(type) {
		case *tg.MessageEntityMentionName:
			point(v.UserID)
		case *tg.MessageEntityMention:
			if units == nil {
				units = utf16.Encode([]rune(text))
			}
			if v.Offset < 0 || v.Length <= 1 || v.Offset+v.Length > len(units) {
				continue
			}
			name := strings.TrimPrefix(string(utf16.Decode(units[v.Offset:v.Offset+v.Length])), "@")
			id, ok := b.userByUsername(name, self)
			if !ok {
				continue
			}
			entities = append(entities, bridge.Entity{Kind: "mention", Offset: v.Offset, Length: v.Length, Mention: strconv.FormatInt(id, 10)})
			added = true
			point(id)
		}
	}
	if added {
		sort.SliceStable(entities, func(i, j int) bool { return entities[i].Offset < entities[j].Offset })
	}
	return entities, people
}

// userByUsername is the person a username names: the owner, or one of the users Telegram
// sent along. Usernames are matched without regard to case, as Telegram does.
func (b *peerBook) userByUsername(name string, self int64) (int64, bool) {
	if name == "" {
		return 0, false
	}
	for _, own := range b.selfUsernames {
		if strings.EqualFold(own, name) {
			return self, true
		}
	}
	for id, u := range b.users {
		if hasUsername(u, name) {
			return id, true
		}
	}
	return 0, false
}

// hasUsername is whether name is one of the user's usernames: the main one or an active
// collectible one.
func hasUsername(u *tg.User, name string) bool {
	if u.Username != "" && strings.EqualFold(u.Username, name) {
		return true
	}
	for _, n := range u.Usernames {
		if n.Active && strings.EqualFold(n.Username, name) {
			return true
		}
	}
	return false
}

// usernamesOf lists a user's usernames: the main one and the active collectible ones.
func usernamesOf(u *tg.User) []string {
	var out []string
	if u.Username != "" {
		out = append(out, u.Username)
	}
	for _, n := range u.Usernames {
		if n.Active && n.Username != "" {
			out = append(out, n.Username)
		}
	}
	return out
}
