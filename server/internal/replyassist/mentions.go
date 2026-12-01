package replyassist

import (
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"app.local/server/internal/namemarks"
)

// Finding people of the owner's contacts who are not in a chat but whom its
// messages name, so a run writes their name as the owner does. It only ever
// adds a name to what AI is told, so it is strict: whatever is not clearly
// the name of one person names no one.

const (
	// maxMentionedPerMessage and maxMentioned bound the people found.
	maxMentionedPerMessage = 5
	maxMentioned           = 100
)

// honorifics come before a name and are none themselves (lower case).
var honorifics = map[string]bool{
	"anh": true, "chị": true, "em": true, "cô": true, "chú": true, "bác": true, "ông": true, "bà": true, "cậu": true,
	"dì": true, "thím": true, "mợ": true, "dượng": true, "cháu": true, "con": true, "bạn": true, "thầy": true, "sếp": true,
	"mr": true, "ms": true, "mrs": true, "miss": true,
}

func isHonorific(word string) bool { return honorifics[strings.ToLower(word)] }

// capital reports whether word begins with an upper-case letter.
func capital(word string) bool {
	r, _ := utf8.DecodeRuneInString(word)
	return unicode.IsUpper(r)
}

// words splits text at everything that is not part of a word.
func words(text string) []string {
	return strings.FieldsFunc(text, func(r rune) bool { return !namemarks.InWord(r) })
}

// callNames are what messages may call a person by: the whole name, when it
// has several words and a capital one, and what follows the honorifics of
// the name and of how the owner addresses them, when every word of it is
// capital.
func callNames(name, addressForm string) []string {
	var out []string
	name = namemarks.Normal(name, false)
	if all := words(name); len(all) > 1 && slices.ContainsFunc(all, capital) &&
		slices.ContainsFunc(all, func(w string) bool { return !isHonorific(w) }) {
		out = append(out, name)
	}
	for _, label := range []string{name, namemarks.Normal(addressForm, false)} {
		rest := label
		for rest != "" {
			first, after, _ := strings.Cut(rest, " ")
			if !isHonorific(strings.Trim(first, ".")) {
				break
			}
			rest = after
		}
		if all := words(rest); len(all) > 0 && !slices.ContainsFunc(all, func(w string) bool { return !capital(w) }) {
			out = append(out, rest)
		}
	}
	slices.Sort(out)
	return slices.Compact(out)
}

// label is something a person is called.
type label struct {
	id   int64
	text string
}

// mentioned lists the people of names (what each may be called) whom texts
// name, with the indexes of the texts. others are everything anyone is
// called whom a name could also mean, people of names included.
func mentioned(texts []string, names []label, others []label) map[int64][]int {
	var finder namemarks.Finder
	for _, n := range names {
		finder.Add(n.text, n.id)
	}
	type hit struct {
		id    int64
		texts []int
		// sure: several words, or seen where a capital letter says it is a
		// name.
		sure bool
	}
	hits := map[string]*hit{}
	for i, text := range texts {
		text = namemarks.Normal(text, true)
		for _, m := range finder.Find(text) {
			if len(m.IDs) != 1 || partOfLonger(text, m) {
				continue
			}
			name := text[m.Start:m.End]
			h := hits[name]
			if h == nil {
				h = &hit{id: m.IDs[0]}
				hits[name] = h
			}
			h.texts = append(h.texts, i)
			h.sure = h.sure || len(words(name)) > 1 || !beginsSentence(text[:m.Start])
		}
	}
	out := map[int64][]int{}
	var lowered []label
	for name, h := range hits {
		if !h.sure {
			continue
		}
		if lowered == nil {
			lowered = make([]label, len(others))
			for i, o := range others {
				lowered[i] = label{o.id, strings.ToLower(namemarks.Normal(o.text, false))}
			}
		}
		var same namemarks.Finder
		same.Add(strings.ToLower(name), h.id)
		if slices.ContainsFunc(lowered, func(o label) bool { return o.id != h.id && len(same.Find(o.text)) > 0 }) {
			continue
		}
		out[h.id] = append(out[h.id], h.texts...)
	}
	for id, list := range out {
		slices.Sort(list)
		out[id] = slices.Compact(list)
	}
	return out
}

// joiners between two words make one of them.
const joiners = "-_@./'’"

// partOfLonger reports whether the name at m may be part of a longer one
// that is not known: another capital word is next to it, or it is joined to
// one. An honorific before it is none, unless a capital word comes before
// that ("Nguyễn Anh Minh"); after it, it may be part of the name
// ("Minh Anh").
func partOfLonger(text string, m namemarks.Match) bool {
	before, after := text[:m.Start], text[m.End:]
	if last, _ := utf8.DecodeLastRuneInString(before); before != "" && strings.ContainsRune(joiners, last) {
		if word, _ := lastWord(before[:len(before)-utf8.RuneLen(last)]); word != "" || last == '@' {
			return true
		}
	}
	for rest := before; strings.HasSuffix(rest, " "); {
		word, start := lastWord(rest[:len(rest)-1])
		if word == "" || !capital(word) {
			break
		}
		if !isHonorific(word) {
			return true
		}
		rest = rest[:start]
	}
	first, size := utf8.DecodeRuneInString(after)
	if size > 0 && (first == ' ' || strings.ContainsRune(joiners, first)) {
		rest := after[size:]
		end := strings.IndexFunc(rest, func(r rune) bool { return !namemarks.InWord(r) })
		if end < 0 {
			end = len(rest)
		}
		if word := rest[:end]; word != "" && (first != ' ' || capital(word)) {
			return true
		}
	}
	return false
}

// lastWord is the word text ends with, and where it starts; "" when it ends
// with something else.
func lastWord(text string) (string, int) {
	start := len(strings.TrimRightFunc(text, namemarks.InWord))
	return text[start:], start
}

// beginsSentence reports whether what follows before begins a sentence,
// where any word is capital: the text, a line, or after . ! ? …, also with
// opening signs or a list's number or letter in between.
func beginsSentence(before string) bool {
	for before != "" {
		r, size := utf8.DecodeLastRuneInString(before)
		switch {
		case strings.ContainsRune("\n.!?…", r):
			return true
		case namemarks.InWord(r):
			// A list's number or letter, or a word of the sentence.
			word, start := lastWord(before)
			if utf8.RuneCountInString(word) > 1 && strings.Trim(word, "0123456789") != "" {
				return false
			}
			before = before[:start]
		default:
			before = before[:len(before)-size]
		}
	}
	return true
}

// rankMentioned orders the people found by how many texts name them, keeps
// those among the first maxMentionedPerMessage of a text, and bounds them.
func rankMentioned(found map[int64][]int) []int64 {
	ids := make([]int64, 0, len(found))
	for id := range found {
		ids = append(ids, id)
	}
	slices.SortFunc(ids, func(a, b int64) int {
		if d := len(found[b]) - len(found[a]); d != 0 {
			return d
		}
		return int(min(max(a-b, -1), 1))
	})
	inText := map[int]int{}
	var out []int64
	for _, id := range ids {
		kept := false
		for _, i := range found[id] {
			if inText[i] < maxMentionedPerMessage {
				inText[i]++
				kept = true
			}
		}
		if kept && len(out) < maxMentioned {
			out = append(out, id)
		}
	}
	return out
}
