// Package namemarks handles the marks that stand for a person in text an AI
// wrote for the owner, so the text shows the name the person has now.
//
// A text is stored with {{u:<user id>}}. A run reads and writes
// {{u:<user id>:<key>}} instead, with a key of its own: what only looks like
// a mark in a message, a tool's answer or a note never becomes one. The key
// keeps data and marks apart; it authenticates nothing, and the ids are
// checked all the same.
//
// The package knows no database and no rule of who may be named: callers
// pass the names and the ids. Whether a text holds marks at all is a flag
// kept with it; text without the flag is never passed to Show.
package namemarks

import (
	"crypto/rand"
	"encoding/hex"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

// What a text says without a name. None is longer, in bytes, than the
// shortest mark of a run, so replacing one never makes a text larger.
const (
	// Owner is the owner, who reads the text.
	Owner = "bạn"
	// Unknown is an id the owner may not look up, or one a run was not given.
	Unknown = "người chưa rõ"
	// Deleted is a person whose account is gone.
	Deleted = "người dùng đã xoá"
)

// NameMax bounds a name, in characters. A mark counts as that many when a
// text is held to its bound, so showing the names never takes it past it.
const NameMax = 64

// maxID is the largest id a mark holds: JavaScript reads it exactly.
const maxID = 1<<53 - 1

// opening begins every mark.
const opening = "{{u:"

var (
	storedRE = regexp.MustCompile(`\{\{u:([0-9]{1,20})\}\}`)
	keyRE    = regexp.MustCompile(`^[0-9a-f]{16}$`)
	keyedRE  = regexp.MustCompile(`^\{\{u:([0-9]{1,20}):([0-9a-f]{16})\}\}`)
)

// NewKey is the key of one run: 16 random hex digits.
func NewKey() string {
	var b [8]byte
	_, _ = rand.Read(b[:]) // never fails
	return hex.EncodeToString(b[:])
}

// ValidKey reports whether key has the form NewKey gives.
func ValidKey(key string) bool { return keyRE.MatchString(key) }

// parseID reads the id of a mark; false for one no user has, or written
// another way than the server does.
func parseID(digits string) (int64, bool) {
	id, err := strconv.ParseInt(digits, 10, 64)
	return id, err == nil && id > 0 && id <= maxID && digits[0] != '0'
}

// IDs lists the people marked in a stored text, each once, in order.
func IDs(text string) []int64 {
	var out []int64
	for _, m := range storedRE.FindAllStringSubmatch(text, -1) {
		if id, ok := parseID(m[1]); ok && !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	return out
}

// Show puts the names into a stored text, in one pass: a name that itself
// looks like a mark stays as it is.
func Show(text string, name func(id int64) string) string {
	return storedRE.ReplaceAllStringFunc(text, func(mark string) string {
		id, ok := parseID(mark[len(opening) : len(mark)-2])
		if !ok {
			return Unknown
		}
		return name(id)
	})
}

// Keyed is a stored text as the run of key reads it.
func Keyed(text, key string) string {
	return storedRE.ReplaceAllStringFunc(text, func(mark string) string {
		return mark[:len(mark)-2] + ":" + key + "}}"
	})
}

// Run is what a run may write.
type Run struct {
	Key string
	// Owner is the owner's own id: a mark of it becomes the word Owner.
	Owner int64
	// Allowed are the people the run was given.
	Allowed map[int64]bool
}

// Store turns a text of the run into the one to keep. A mark of its key
// becomes a stored one, or Unknown when the run was not given the person;
// anything else that begins like a mark is broken up, so it never reads as
// one.
func (r Run) Store(text string) string {
	return r.replace(text, func(id int64, ok bool) string {
		switch {
		case ok && id == r.Owner:
			return Owner
		case ok && r.Allowed[id]:
			return opening + strconv.FormatInt(id, 10) + "}}"
		}
		return Unknown
	}, "{ {u:")
}

// Plain replaces the marks of the run in a text that holds none, and leaves
// the rest as it is.
func (r Run) Plain(text string) string {
	return r.replace(text, func(int64, bool) string { return Unknown }, opening)
}

// Marked reports whether a text of the run holds a mark of its key.
func (r Run) Marked(text string) bool {
	found := false
	r.replace(text, func(int64, bool) string { found = true; return "" }, "")
	return found
}

// replace puts mark's answer in place of each mark of the run's key, and
// other in place of any other opening, in one pass.
func (r Run) replace(text string, mark func(id int64, ok bool) string, other string) string {
	if !strings.Contains(text, opening) {
		return text
	}
	var b strings.Builder
	for {
		at := strings.Index(text, opening)
		if at < 0 {
			b.WriteString(text)
			return b.String()
		}
		b.WriteString(text[:at])
		text = text[at:]
		if m := keyedRE.FindStringSubmatch(text); m != nil && m[2] == r.Key {
			b.WriteString(mark(parseID(m[1])))
			text = text[len(m[0]):]
		} else {
			b.WriteString(other)
			text = text[len(opening):]
		}
	}
}

// Length counts the characters of a stored text as its bound does: each
// mark counts as the longest name.
func Length(text string) int {
	n := utf8.RuneCountInString(text)
	for _, mark := range storedRE.FindAllString(text, -1) {
		n += NameMax - len(mark)
	}
	return n
}
