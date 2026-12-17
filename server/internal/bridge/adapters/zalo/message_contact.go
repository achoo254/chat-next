package zalo

import (
	"encoding/json"
	"strings"

	"app.local/server/internal/bridge"
)

// actionContactSuffix ends the action of a shared contact card ("recommened.user"
// in zca-js's spelling); a link card's action is actionLink.
const actionContactSuffix = ".user"

// contactCard is the contact card a "chat.recommended" message shares, nil when it
// is not one. Zalo writes the person's name in the title and their phone number in
// the description as a JSON object ({"phone":"+84 …"}, seen on a real account
// 17/12/2026); a card whose number is hidden keeps only the name. The picture on
// the card (thumb) is the person's avatar, copied when it is on Zalo's CDN (the avatar host first).
func contactCard(ev wireEvent) *bridge.Contact {
	if string(ev.MsgType) != msgTypeRecommended {
		return nil
	}
	var card linkCard
	if err := json.Unmarshal(unquoted(ev.Content), &card); err != nil || card.Action == actionLink {
		return nil
	}
	var desc struct {
		Phone *string `json:"phone"`
	}
	phoneGiven := json.Unmarshal([]byte(strings.TrimSpace(card.Description)), &desc) == nil && desc.Phone != nil
	if !phoneGiven && !strings.HasSuffix(card.Action, actionContactSuffix) {
		return nil
	}
	c := &bridge.Contact{Name: oneLine(card.Title, linkTitleMax)}
	if desc.Phone != nil {
		c.Phone = strings.TrimSpace(*desc.Phone)
	}
	if c.Name == "" && c.Phone == "" {
		return nil
	}
	switch thumb := strings.TrimSpace(card.Thumb); {
	case avatarAllowed(thumb):
		c.PhotoRef = avatarRef + thumb
	case mediaAllowed(thumb):
		c.PhotoRef = mediaRef + thumb
	}
	return c
}

// setContent fills a message's text, files and entities, or its contact card,
// which then stands alone as Telegram's does.
func setContent(m *bridge.Message, ev wireEvent) {
	if c := contactCard(ev); c != nil {
		m.Contact = c
		return
	}
	m.Text, m.Media, m.Entities = messageContent(ev)
}
