// Package reader reads numbers out of report messages with fixed templates
// (ADR 0036): no AI and no guessing. The primitives (number tokens, labels,
// headings, periods, unit conversion) follow spec/metric-numbers/SPEC.md
// and its test vectors, which the TypeScript twin in packages/core passes
// too; a template (template.go) is learned from one sample message and read
// against later ones.
package reader

import (
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

// Number is a number token of one line: Start and End are rune offsets in
// the line (End past the unit when there is one), Value the canonical
// decimal ("-1234.5"), Unit "", "%", "k", "tr" or "tỷ".
type Number struct {
	Start, End int
	Value      string
	Unit       string
}

// unitSpellings maps each accepted unit, lowercased and NFC, to its
// canonical name; longer spellings are tried first.
var unitSpellings = []struct{ spelling, unit string }{
	{"triệu", "tr"},
	{"tr", "tr"},
	{"tỷ", "tỷ"},
	{"tỉ", "tỷ"},
	{"k", "k"},
	{"%", "%"},
}

// maxUnitRunes bounds the runes a unit spelling takes before NFC (a
// decomposed "triệu" is 7).
const maxUnitRunes = 8

func isDigit(r rune) bool { return r >= '0' && r <= '9' }

func isWord(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || unicode.Is(unicode.Mn, r)
}

func isSign(r rune) bool { return r == '+' || r == '-' || r == '−' }

// Numbers returns the number tokens of one line, in order. Dates and times
// (11/2026, 23/11, 08:30), period tails (the 2026 of T3/2026), list markers at the start of a line ("1." and
// "2)"), and digits glued to letters ("T11", "5G") are not numbers.
func Numbers(line string) []Number {
	runes := []rune(line)
	n := len(runes)
	var out []Number
	for i := 0; i < n; {
		start := i
		negative := false
		var j int
		switch {
		case isSign(runes[i]) && i+1 < n && isDigit(runes[i+1]) && (i == 0 || !isWord(runes[i-1]) && !isDigit(runes[i-1])):
			negative = runes[i] != '+'
			j = i + 1
		case isDigit(runes[i]) && (i == 0 || !isWord(runes[i-1]) && runes[i-1] != '.' && runes[i-1] != ',') && !periodTail(runes, i):
			j = i
		default:
			i++
			continue
		}
		k := j
		for k < n && (isDigit(runes[k]) || (runes[k] == '.' || runes[k] == ',') && k+1 < n && isDigit(runes[k+1])) {
			k++
		}
		// A date or a time: skip the whole group.
		if k+1 < n && (runes[k] == '/' || runes[k] == ':') && isDigit(runes[k+1]) {
			for k < n && (isDigit(runes[k]) || runes[k] == '/' || runes[k] == ':' || runes[k] == '.' || runes[k] == ',') {
				k++
			}
			i = k
			continue
		}
		if !negative && start == firstNonSpace(runes) && k < n && (runes[k] == ')' || runes[k] == '.' && (k+1 == n || unicode.IsSpace(runes[k+1]))) {
			i = k + 1 // a list marker
			continue
		}
		value, ok := canonical(string(runes[j:k]), negative)
		if !ok {
			i = k
			continue
		}
		unit, end := unitAt(runes, k)
		if end == k && k < n && isWord(runes[k]) {
			for k < n && isWord(runes[k]) {
				k++
			}
			i = k
			continue
		}
		out = append(out, Number{Start: start, End: end, Value: value, Unit: unit})
		i = end
	}
	return out
}

// periodTail reports digits glued by "/" to a word (the "2026" of
// "T3/2026" or "Q4/2026"): the tail of a period, not a number.
func periodTail(runes []rune, i int) bool {
	return i >= 2 && runes[i-1] == '/' && isWord(runes[i-2])
}

func firstNonSpace(runes []rune) int {
	for i, r := range runes {
		if !unicode.IsSpace(r) {
			return i
		}
	}
	return len(runes)
}

// unitAt reads a unit at runes[k:], after at most one space; it returns the
// canonical unit and where it ends, or ("", k).
func unitAt(runes []rune, k int) (string, int) {
	at := k
	if at < len(runes) && (runes[at] == ' ' || runes[at] == ' ') {
		at++
	}
	for m := min(maxUnitRunes, len(runes)-at); m >= 1; m-- {
		end := at + m
		if end < len(runes) && isWord(runes[end]) {
			continue
		}
		got := norm.NFC.String(strings.ToLower(string(runes[at:end])))
		for _, u := range unitSpellings {
			if got == u.spelling {
				return u.unit, end
			}
		}
	}
	return "", k
}

// canonical turns the digits and separators of a number into the canonical
// decimal. With both "." and ",", the one written last is the decimal mark
// and the other groups thousands. With "." only: one dot followed by
// exactly three digits, or several dots, group thousands; otherwise the dot
// is the decimal mark. With "," only: one comma is the decimal mark
// (Vietnamese), several group thousands. Thousands groups must have three
// digits.
func canonical(body string, negative bool) (string, bool) {
	dots, commas := strings.Count(body, "."), strings.Count(body, ",")
	var thousands, decimal string
	switch {
	case dots > 0 && commas > 0:
		if strings.LastIndex(body, ".") > strings.LastIndex(body, ",") {
			thousands, decimal = ",", "."
		} else {
			thousands, decimal = ".", ","
		}
		if strings.Count(body, decimal) != 1 {
			return "", false
		}
	case dots > 1:
		thousands = "."
	case dots == 1:
		if len(body)-strings.Index(body, ".")-1 == 3 {
			thousands = "."
		} else {
			decimal = "."
		}
	case commas > 1:
		thousands = ","
	case commas == 1:
		decimal = ","
	}
	intPart, frac := body, ""
	if decimal != "" {
		at := strings.Index(body, decimal)
		intPart, frac = body[:at], body[at+1:]
	}
	if thousands != "" {
		groups := strings.Split(intPart, thousands)
		for gi, g := range groups {
			if g == "" || gi > 0 && len(g) != 3 || gi == 0 && len(g) > 3 {
				return "", false
			}
		}
		intPart = strings.Join(groups, "")
	}
	return formatDecimal(negative, intPart, frac), true
}

// formatDecimal writes sign, integer and fraction digits canonically: no
// leading zeros, no trailing fraction zeros, no "-0".
func formatDecimal(negative bool, intPart, frac string) string {
	intPart = strings.TrimLeft(intPart, "0")
	if intPart == "" {
		intPart = "0"
	}
	frac = strings.TrimRight(frac, "0")
	out := intPart
	if frac != "" {
		out += "." + frac
	}
	if negative && out != "0" {
		out = "-" + out
	}
	return out
}

// unitExponent is the power of ten of each scaled unit; any other unit
// (a count such as "đơn") counts as 0.
var unitExponent = map[string]int{"": 0, "k": 3, "tr": 6, "tỷ": 9}

// Convert expresses value (canonical decimal, in unit from) in unit to. A
// percentage converts only to a percentage; a percentage metric takes a
// number without unit as percent. It reports false when the units do not
// convert.
func Convert(value, from, to string) (string, bool) {
	switch {
	case from == "%" || to == "%":
		if to != "%" || from != "%" && from != "" {
			return "", false
		}
		return value, true
	}
	fromExp, ok := unitExponent[from]
	if !ok {
		return "", false
	}
	return shiftDecimal(value, fromExp-unitExponent[to]), true
}

// shiftDecimal multiplies a canonical decimal by 10^n.
func shiftDecimal(value string, n int) string {
	negative := strings.HasPrefix(value, "-")
	value = strings.TrimPrefix(value, "-")
	intPart, frac, _ := strings.Cut(value, ".")
	digits := intPart + frac
	point := len(intPart) + n
	switch {
	case point <= 0:
		return formatDecimal(negative, "0", strings.Repeat("0", -point)+digits)
	case point >= len(digits):
		return formatDecimal(negative, digits+strings.Repeat("0", point-len(digits)), "")
	default:
		return formatDecimal(negative, digits[:point], digits[point:])
	}
}
