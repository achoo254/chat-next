package reader

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"
)

// Bounds of a template.
const (
	MaxFields = 50
	// MaxTextRunes bounds the text a template is learned from or read in.
	MaxTextRunes = 20000
)

// Read statuses.
const (
	StatusRead      = "read"
	StatusUnmatched = "unmatched"
	StatusIgnored   = "ignored"
)

// ErrMark is a mark that cannot become a field; the error says which and
// why, naming the field key only.
var ErrMark = errors.New("reader: invalid mark")

// Mark is a number the user marked in the sample message: Start and End
// are UTF-16 offsets in its text (ADR 0004), Key the field it becomes.
type Mark struct {
	Key        string
	Start, End int
}

// Field is one number of a template: the Index-th number token of the line
// whose words before its first number read Anchor, under the heading whose
// label is Block ("" when no heading is above it). Unit is the unit the
// sample showed, used when a later message writes the number bare.
type Field struct {
	Key      string `json:"key"`
	Anchor   string `json:"anchor"`
	Block    string `json:"block"`
	Index    int    `json:"index"`
	Unit     string `json:"unit"`
	Required bool   `json:"required"`
}

// Template is a text template: its fields, in mark order. It holds labels
// (anchor and heading words without digits), never a value.
type Template struct {
	Fields []Field `json:"fields"`
}

// Value is one field read from a message. Period is the period the
// field's heading names, nil when it names none.
type Value struct {
	Key    string
	Value  string
	Unit   string
	Period *Period
}

// Result is a template read against a message: StatusRead when every
// required field was found, StatusIgnored when none was (another kind of
// message), StatusUnmatched otherwise, with the anchors that were missing.
// Values holds what was found, whatever the status.
type Result struct {
	Status  string
	Values  []Value
	Missing []string
}

var keyPattern = regexp.MustCompile(`^[a-z0-9_]{1,40}$`)

// ValidKey reports a field key: 1 to 40 of a-z 0-9 _.
func ValidKey(key string) bool { return keyPattern.MatchString(key) }

// line is one line of a message with its number tokens and the index of
// the heading above it (-1 when none).
type line struct {
	text    string
	numbers []Number
	heading int
	// utf16Start is where the line starts in the text; utf16At maps a rune
	// offset of the line to its UTF-16 offset in the text.
	utf16Start int
	utf16At    []int
}

func splitLines(text string) []line {
	var out []line
	offset := 0
	heading := -1
	for _, raw := range strings.Split(text, "\n") {
		runes := []rune(raw)
		at := make([]int, len(runes)+1)
		pos := offset
		for i, r := range runes {
			at[i] = pos
			pos += len(utf16.Encode([]rune{r}))
		}
		at[len(runes)] = pos
		l := line{text: raw, numbers: Numbers(raw), heading: heading, utf16Start: offset, utf16At: at}
		if IsHeading(raw) {
			heading = len(out)
		}
		out = append(out, l)
		offset = pos + 1 // the newline
	}
	return out
}

// anchor is the label of the words before the line's first number.
func (l line) anchor() string {
	if len(l.numbers) == 0 {
		return Label(l.text)
	}
	return Label(string([]rune(l.text)[:l.numbers[0].Start]))
}

func block(lines []line, l line) string {
	if l.heading < 0 {
		return ""
	}
	return Label(lines[l.heading].text)
}

// Learn makes a template from a sample message and the numbers marked in
// it. Each mark must fall on a number token with words before the line's
// first number, and no two marks may name the same number.
func Learn(text string, marks []Mark) (Template, error) {
	if len([]rune(text)) > MaxTextRunes {
		return Template{}, fmt.Errorf("%w: the message is too long", ErrMark)
	}
	if len(marks) == 0 || len(marks) > MaxFields {
		return Template{}, fmt.Errorf("%w: mark 1 to %d numbers", ErrMark, MaxFields)
	}
	lines := splitLines(text)
	seenKey := map[string]bool{}
	seenField := map[[3]string]bool{}
	t := Template{}
	for _, m := range marks {
		if !keyPattern.MatchString(m.Key) || seenKey[m.Key] {
			return Template{}, fmt.Errorf("%w: field key %q must be unique, 1 to 40 of a-z 0-9 _", ErrMark, m.Key)
		}
		seenKey[m.Key] = true
		f, ok := fieldAt(lines, m)
		if !ok {
			return Template{}, fmt.Errorf("%w: field %s is not on a number", ErrMark, m.Key)
		}
		if f.Anchor == "" {
			return Template{}, fmt.Errorf("%w: field %s needs words before the numbers of its line", ErrMark, m.Key)
		}
		id := [3]string{f.Anchor, f.Block, fmt.Sprint(f.Index)}
		if seenField[id] {
			return Template{}, fmt.Errorf("%w: field %s marks a number already marked", ErrMark, m.Key)
		}
		seenField[id] = true
		t.Fields = append(t.Fields, f)
	}
	return t, nil
}

func fieldAt(lines []line, m Mark) (Field, bool) {
	if m.Start < 0 || m.End <= m.Start {
		return Field{}, false
	}
	for _, l := range lines {
		for i, n := range l.numbers {
			start, end := l.utf16At[n.Start], l.utf16At[n.End]
			if m.Start >= start && m.Start < end && m.End <= end {
				return Field{Key: m.Key, Anchor: l.anchor(), Block: block(lines, l), Index: i, Unit: n.Unit, Required: true}, true
			}
		}
	}
	return Field{}, false
}

// Valid checks a stored template.
func (t Template) Valid() error {
	if len(t.Fields) == 0 || len(t.Fields) > MaxFields {
		return fmt.Errorf("%w: a template has 1 to %d fields", ErrMark, MaxFields)
	}
	for _, f := range t.Fields {
		if !keyPattern.MatchString(f.Key) || f.Anchor == "" || f.Index < 0 {
			return fmt.Errorf("%w: field %q", ErrMark, f.Key)
		}
	}
	return nil
}

// Read reads the template against a message written at ref (the time a
// heading without a year is taken against).
func (t Template) Read(text string, ref time.Time) Result {
	if len([]rune(text)) > MaxTextRunes {
		text = string([]rune(text)[:MaxTextRunes])
	}
	lines := splitLines(text)
	res := Result{}
	found, required, requiredFound := 0, 0, 0
	missing := map[string]bool{}
	for _, f := range t.Fields {
		if f.Required {
			required++
		}
		v, ok := readField(lines, f, ref)
		if !ok {
			if f.Required && !missing[f.Anchor] {
				missing[f.Anchor] = true
				res.Missing = append(res.Missing, f.Anchor)
			}
			continue
		}
		found++
		if f.Required {
			requiredFound++
		}
		res.Values = append(res.Values, v)
	}
	switch {
	case found == 0:
		res.Status = StatusIgnored
	case requiredFound == required:
		res.Status = StatusRead
	default:
		res.Status = StatusUnmatched
	}
	return res
}

func readField(lines []line, f Field, ref time.Time) (Value, bool) {
	for _, l := range lines {
		if len(l.numbers) <= f.Index || l.anchor() != f.Anchor || block(lines, l) != f.Block {
			continue
		}
		n := l.numbers[f.Index]
		unit := n.Unit
		if unit == "" {
			unit = f.Unit
		}
		v := Value{Key: f.Key, Value: n.Value, Unit: unit}
		if l.heading >= 0 {
			if p, ok := ParsePeriod(lines[l.heading].text, ref); ok {
				v.Period = &p
			}
		}
		return v, true
	}
	return Value{}, false
}
