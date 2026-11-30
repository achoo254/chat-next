package replyassist

import (
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/namemarks"
)

// Field bounds, in characters.
const (
	maxShortField = 64
	maxNotes      = 2000
	maxSummary    = 2000
	maxListItems  = 20
	maxItemText   = 500
	maxDraftText  = 4000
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
	directionNames = map[appv1.OpenItemDirection]string{
		appv1.OpenItemDirection_OPEN_ITEM_DIRECTION_OWNER_OWES: "owner_owes",
		appv1.OpenItemDirection_OPEN_ITEM_DIRECTION_THEY_OWE:   "they_owe",
	}
	statusNames = map[appv1.OpenItemStatus]string{
		appv1.OpenItemStatus_OPEN_ITEM_STATUS_OPEN:      "open",
		appv1.OpenItemStatus_OPEN_ITEM_STATUS_DONE:      "done",
		appv1.OpenItemStatus_OPEN_ITEM_STATUS_DISMISSED: "dismissed",
	}
	outcomeNames = map[appv1.DraftOutcome]string{
		appv1.DraftOutcome_DRAFT_OUTCOME_SENT:      "sent",
		appv1.DraftOutcome_DRAFT_OUTCOME_EDITED:    "edited",
		appv1.DraftOutcome_DRAFT_OUTCOME_DISCARDED: "discarded",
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

// cleanMarked is cleanText of many lines for a text to store with name
// marks, each counted as the longest name.
func cleanMarked(s string, limit int) (string, bool) {
	s = strings.TrimSpace(s)
	return s, namemarks.Length(s) <= limit && plainText(s, true)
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

// timeOrNil is a stored time of a Unix-seconds field (0: none).
func timeOrNil(sec int64) *time.Time {
	if sec <= 0 {
		return nil
	}
	t := time.Unix(sec, 0).UTC()
	return &t
}
