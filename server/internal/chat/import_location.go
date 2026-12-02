package chat

import (
	"math"
	"strings"
	"unicode/utf8"

	appv1 "app.local/server/gen/app/v1"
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
// It is nil when neither is left.
func importedContact(c *appv1.SharedContact) *appv1.SharedContact {
	if c == nil {
		return nil
	}
	name := fitRunes(cleanLine(c.GetName()), contactNameMaxRunes)
	phone := cleanPhone(c.GetPhone())
	if name == "" && phone == "" {
		return nil
	}
	return &appv1.SharedContact{Name: name, Phone: phone}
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

// cleanLine drops invalid UTF-8 and control characters and collapses white
// space, so a name reads as one line.
func cleanLine(s string) string {
	s = strings.ToValidUTF8(s, "")
	s = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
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
