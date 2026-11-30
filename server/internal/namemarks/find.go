package namemarks

import (
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

// Normal is a text as names are looked for in it: NFC, with each run of
// white space as one space. With lines, a run that holds a line break is
// one line break.
func Normal(text string, lines bool) string {
	var b strings.Builder
	space := rune(0)
	for _, r := range norm.NFC.String(text) {
		if unicode.IsSpace(r) {
			if lines && (r == '\n' || r == '\r' || r == '\u0085' || r == ' ' || r == ' ') {
				space = '\n'
			} else if space == 0 {
				space = ' '
			}
			continue
		}
		if space != 0 && b.Len() > 0 {
			b.WriteRune(space)
		}
		space = 0
		b.WriteRune(r)
	}
	return b.String()
}

// InWord reports whether r is part of a word.
func InWord(r rune) bool { return unicode.IsLetter(r) || unicode.IsMark(r) || unicode.IsDigit(r) }

// Finder finds whole names in texts, case and accents as they are.
type Finder struct {
	byFirst map[rune][]*entry
	byName  map[string]*entry
}

type entry struct {
	name string
	ids  []int64
}

// Match is a name found in a normal text, at text[Start:End].
type Match struct {
	Start, End int
	// IDs are the people of that name.
	IDs []int64
}

// Add makes f look for name, of the person id.
func (f *Finder) Add(name string, id int64) {
	name = Normal(name, false)
	if name == "" {
		return
	}
	if f.byName == nil {
		f.byName, f.byFirst = map[string]*entry{}, map[rune][]*entry{}
	}
	e := f.byName[name]
	if e == nil {
		e = &entry{name: name}
		f.byName[name] = e
		first, _ := utf8.DecodeRuneInString(name)
		f.byFirst[first] = append(f.byFirst[first], e)
	}
	for _, known := range e.ids {
		if known == id {
			return
		}
	}
	e.ids = append(e.ids, id)
}

// Find lists the names in text (Normal), in order. A name within a longer
// one is not listed there; names that only overlap both are.
func (f *Finder) Find(text string) []Match {
	var out []Match
	end := 0
	before := rune(0)
	for i, r := range text {
		var longest *entry
		for _, e := range f.byFirst[r] {
			if (longest == nil || len(e.name) > len(longest.name)) && whole(text, i, before, r, e.name) {
				longest = e
			}
		}
		if longest != nil && i+len(longest.name) > end {
			end = i + len(longest.name)
			out = append(out, Match{Start: i, End: end, IDs: longest.ids})
		}
		before = r
	}
	return out
}

// whole reports whether name stands at text[at:] and is not part of a
// longer word.
func whole(text string, at int, before, first rune, name string) bool {
	if !strings.HasPrefix(text[at:], name) || InWord(before) && InWord(first) {
		return false
	}
	last, _ := utf8.DecodeLastRuneInString(name)
	after, size := utf8.DecodeRuneInString(text[at+len(name):])
	return size == 0 || !InWord(last) || !InWord(after)
}
