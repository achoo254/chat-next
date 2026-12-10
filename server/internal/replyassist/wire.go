package replyassist

import (
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	appv1 "app.local/server/gen/app/v1"
)

// Field bounds, in characters.
const (
	maxShortField = 64
	maxNotes      = 2000
	maxSummary    = 2000
	maxListItems  = 20
)

var (
	appNames = map[appv1.ContactApp]string{
		appv1.ContactApp_CONTACT_APP_TELEGRAM: "telegram",
		appv1.ContactApp_CONTACT_APP_ZALO:     "zalo",
	}
	roleNames = map[appv1.ContactRole]string{
		appv1.ContactRole_CONTACT_ROLE_BOSS:       "boss",
		appv1.ContactRole_CONTACT_ROLE_COLLEAGUE:  "colleague",
		appv1.ContactRole_CONTACT_ROLE_OTHER_DEPT: "other_dept",
		appv1.ContactRole_CONTACT_ROLE_FAMILY:     "family",
	}
)

// reverse maps a stored name back to its enum (unknown: the zero value).
func reverse[E comparable](m map[E]string, name string) E {
	for k, v := range m {
		if v == name {
			return k
		}
	}
	var zero E
	return zero
}

// cleanText trims s and checks it holds at most limit characters of valid
// UTF-8 without control characters (line breaks and tabs allowed when
// multiline).
func cleanText(s string, limit int, multiline bool) (string, bool) {
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) > limit {
		return "", false
	}
	return s, plainText(s, multiline)
}

// plainText reports whether s is valid UTF-8 without control characters.
func plainText(s string, multiline bool) bool {
	if !utf8.ValidString(s) {
		return false
	}
	for _, r := range s {
		allowed := multiline && (r == '\n' || r == '\t')
		if unicode.IsControl(r) && !allowed {
			return false
		}
	}
	return true
}

// cleanList trims each entry, drops empty ones and checks the bounds.
func cleanList(in []string) ([]string, bool) {
	out := make([]string, 0, len(in))
	for _, v := range in {
		v, ok := cleanText(v, maxShortField, false)
		if !ok {
			return nil, false
		}
		if v != "" {
			out = append(out, v)
		}
	}
	return out, len(out) <= maxListItems
}

func unixOrZero(t *time.Time) int64 {
	if t == nil {
		return 0
	}
	return t.Unix()
}
