package chat

import (
	"math"
	"strconv"
	"strings"
	"unicode/utf8"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/entities"
	"google.golang.org/protobuf/proto"
)

// Limits of a shared place or contact card another app sent; longer text is cut.
const (
	locationTitleMaxRunes   = 256
	locationAddressMaxRunes = 512
	contactNameMaxRunes     = 256
	contactPhoneMaxChars    = 32
)

// importedLocation checks a place or point another app shared: the point must
// be on the map, and the name and address are cleaned and cut. It is nil when
// the point is not a real one, so the message comes without it.
func importedLocation(l *appv1.Location) *appv1.Location {
	if l == nil {
		return nil
	}
	lat, long := l.GetLatitude(), l.GetLongitude()
	if math.IsNaN(lat) || math.IsNaN(long) || lat < -90 || lat > 90 || long < -180 || long > 180 {
		return nil
	}
	return &appv1.Location{
		Latitude:  lat,
		Longitude: long,
		Title:     fitRunes(cleanLine(l.GetTitle()), locationTitleMaxRunes),
		Address:   fitRunes(cleanLine(l.GetAddress()), locationAddressMaxRunes),
	}
}

// importedContact checks a contact card another app shared: the name is
// cleaned and cut, and the phone keeps only what a number is written with.
// It is nil when neither is left. The card's picture, a file the bridge stored, is kept.
func importedContact(c *appv1.SharedContact) *appv1.SharedContact {
	if c == nil {
		return nil
	}
	name := fitRunes(cleanLine(c.GetName()), contactNameMaxRunes)
	phone := cleanPhone(c.GetPhone())
	if name == "" && phone == "" {
		return nil
	}
	return &appv1.SharedContact{Name: name, Phone: phone, Photo: c.GetPhoto()}
}

// cleanPhone keeps the characters a phone number is written with (+, digits,
// spaces, dashes and brackets), white space collapsed. A number longer than
// contactPhoneMaxChars is not a number and is dropped.
func cleanPhone(s string) string {
	kept := strings.Map(func(r rune) rune {
		switch {
		case r >= '0' && r <= '9', r == '+', r == '-', r == '(', r == ')':
			return r
		case r == ' ':
			return ' '
		default:
			return -1
		}
	}, s)
	kept = strings.Join(strings.Fields(kept), " ")
	if len(kept) > contactPhoneMaxChars || !strings.ContainsAny(kept, "0123456789") {
		return ""
	}
	return kept
}

// cleanLine drops invalid UTF-8, control characters and bidi overrides (which
// would make a name read other than it is) and collapses white space, so a name
// reads as one line.
func cleanLine(s string) string {
	s = strings.ToValidUTF8(s, "")
	s = strings.Map(func(r rune) rune {
		switch {
		case r < 0x20 || (r >= 0x7f && r <= 0x9f):
			return ' '
		case (r >= 0x202a && r <= 0x202e) || (r >= 0x2066 && r <= 0x2069):
			return -1
		}
		return r
	}, s)
	return strings.Join(strings.Fields(s), " ")
}

// fitRunes is s cut to at most n runes, the "…" that marks a cut included.
func fitRunes(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return cutRunes(s, n-1)
}

// sharesCard reports whether a message carries a shared place or contact,
// which stands in for its text as a file does.
func sharesCard(m *appv1.Message) bool {
	return m.GetLocation() != nil || m.GetContact() != nil
}

// cardLabel is the text of a message whose shared place or contact Chat could
// not keep, so it still says what it was.
func cardLabel(msg *appv1.Message) string {
	switch {
	case msg.GetLocation() != nil:
		return "[Vị trí]"
	case msg.GetContact() != nil:
		return "[Danh bạ]"
	}
	return ""
}

// withCardText is text with the shared place or contact of m written out after
// it, for an app that gets the message as text: the place's name and address and
// a map link, or the contact's name and number. text alone when m shares neither.
func withCardText(text string, m *appv1.Message) string {
	var card string
	switch l, c := m.GetLocation(), m.GetContact(); {
	case l != nil:
		lat := strconv.FormatFloat(l.GetLatitude(), 'f', 6, 64)
		lon := strconv.FormatFloat(l.GetLongitude(), 'f', 6, 64)
		lines := []string{"📍 " + joinNonEmpty(", ", l.GetTitle(), l.GetAddress())}
		if lines[0] == "📍 " {
			lines[0] = "📍 Vị trí"
		}
		card = strings.Join(append(lines, "https://www.openstreetmap.org/?mlat="+lat+"&mlon="+lon+"#map=16/"+lat+"/"+lon), "\n")
	case c != nil:
		card = "👤 " + joinNonEmpty("\n", c.GetName(), c.GetPhone())
	default:
		return text
	}
	if text == "" {
		return card
	}
	return text + "\n\n" + card
}

// joinNonEmpty joins the parts that are not empty with sep.
func joinNonEmpty(sep string, parts ...string) string {
	kept := parts[:0:0]
	for _, p := range parts {
		if p != "" {
			kept = append(kept, p)
		}
	}
	return strings.Join(kept, sep)
}

// withoutCardText is text without the shared place or contact of m that
// withCardText wrote after it, and the entities that still fit; text and ents
// as they are when it does not end with that card.
func withoutCardText(text string, ents []*appv1.MessageEntity, m *appv1.Message) (string, []*appv1.MessageEntity) {
	card := withCardText("", m)
	switch {
	case text == card:
		return "", nil
	case strings.HasSuffix(text, "\n\n"+card):
		text = strings.TrimSuffix(text, "\n\n"+card)
	default:
		return text, ents
	}
	n := int32(entities.CodePointLength(text))
	kept := ents[:0:0]
	for _, e := range ents {
		if e.GetOffset()+e.GetLength() <= n {
			kept = append(kept, e)
		}
	}
	return text, kept
}

// withoutCard is m without its shared place or contact, to tell an edit of what
// a message says from a live location's new point.
func withoutCard(m *appv1.Message) *appv1.Message {
	c := proto.CloneOf(m)
	c.Location, c.Contact = nil, nil
	return c
}
