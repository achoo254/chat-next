package reader

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"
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
// sample showed, used when a later message writes the number bare. Label
// names the number for people: the words between the previous number and
// it ("ròng" in "Huỷ: 0 → ròng +0"), else Anchor; it plays no part in
// matching, and templates stored before it have none.
type Field struct {
	Key      string `json:"key"`
	Anchor   string `json:"anchor"`
	Block    string `json:"block"`
	Index    int    `json:"index"`
	Unit     string `json:"unit"`
	Required bool   `json:"required"`
	Label    string `json:"label,omitempty"`
}

// Template is a text template: its fields, in mark order, and the label of
// the sample's title (its first line with words). It holds labels (words
// without digits), never a value. With a title, only messages with the
// same title are read and every field is optional; templates stored before
// titles have none and every field required.
type Template struct {
	Title  string  `json:"title,omitempty"`
	Fields []Field `json:"fields"`
}

// Value is one field read from a message. Period is the as-of date the
// message's header names (a full date before the first number, «Kỳ: Hôm
// qua (14/03/2026)»; for a range, the day before the message was sent) when the field's heading names
// no period or one holding that date; else the period the heading names
// (a block about another period); nil when neither names one.
type Value struct {
	Key    string
	Value  string
	Unit   string
	Period *Period
}

// Result is a template read against a message. Without a title:
// StatusRead when every required field was found, StatusIgnored when none
// was (another kind of message), StatusUnmatched otherwise, with the
// anchors that were missing. With a title: StatusIgnored when the
// message's title differs, StatusUnmatched (every anchor missing) when no
// field was found, StatusRead otherwise. Values holds what was found,
// whatever the status.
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

// titleOf is the label of the first line with words ("" when none).
func titleOf(lines []line) string {
	for _, l := range lines {
		if t := Label(l.text); t != "" {
			return t
		}
	}
	return ""
}

// headerPeriod is the as-of date of the message's header: the lines before
// the first one holding a number, the first naming a full date (dd/mm/yyyy,
// or a range with one) and labelled «Kỳ» if there is one, else the first
// naming a full date. A range gives the day before the message was sent,
// or its end when the text was not sent (asOf).
func headerPeriod(lines []line, ref time.Time, sent bool) *Period {
	end := len(lines)
	for i, l := range lines {
		if len(l.numbers) > 0 {
			end = i
			break
		}
	}
	for _, labelled := range []bool{true, false} {
		for _, l := range lines[:end] {
			if labelled && firstWord(l.text) != "kỳ" || !dateRE.MatchString(l.text) {
				continue
			}
			if p, ok := asOf(l.text, ref, sent); ok {
				return &p
			}
		}
	}
	return nil
}

// firstWord is the first word with a letter of a line's label (a label
// keeps an emoji's variation selector, a mark, as a word of its own).
func firstWord(text string) string {
	for _, w := range strings.Fields(Label(text)) {
		if strings.ContainsFunc(w, unicode.IsLetter) {
			return w
		}
	}
	return ""
}

// anchor is the label of the words before the line's first number.
func (l line) anchor() string {
	if len(l.numbers) == 0 {
		return Label(l.text)
	}
	return Label(string([]rune(l.text)[:l.numbers[0].Start]))
}

// numberLabel is the label of the words between the line's i-1-th number
// and its i-th, else the anchor.
func (l line) numberLabel(i int) string {
	if i > 0 {
		if label := Label(string([]rune(l.text)[l.numbers[i-1].End:l.numbers[i].Start])); label != "" {
			return label
		}
	}
	return l.anchor()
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
	t := Template{Title: titleOf(lines)}
	for _, m := range marks {
		if !keyPattern.MatchString(m.Key) || seenKey[m.Key] {
			return Template{}, fmt.Errorf("%w: field key %q must be unique, 1 to 40 of a-z 0-9 _", ErrMark, m.Key)
		}
		seenKey[m.Key] = true
		f, ok := fieldAt(lines, m, t.Title == "")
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

func fieldAt(lines []line, m Mark, required bool) (Field, bool) {
	if m.Start < 0 || m.End <= m.Start {
		return Field{}, false
	}
	for _, l := range lines {
		for i, n := range l.numbers {
			start, end := l.utf16At[n.Start], l.utf16At[n.End]
			if m.Start >= start && m.Start < end && m.End <= end {
				return Field{Key: m.Key, Anchor: l.anchor(), Block: block(lines, l), Index: i, Unit: n.Unit, Required: required, Label: l.numberLabel(i)}, true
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

// Read reads the template against a message sent at sent, in Asia/Saigon
// (the time a heading without a year is taken against, and whose day
// before a header range's values are as of).
func (t Template) Read(text string, sent time.Time) Result {
	return t.read(text, sent, true)
}

// ReadDraft reads the template against a text that was never sent (a
// sample typed in), written on today: a header range's values are as of
// the range's end.
func (t Template) ReadDraft(text string, today time.Time) Result {
	return t.read(text, today, false)
}

func (t Template) read(text string, ref time.Time, sent bool) Result {
	if len([]rune(text)) > MaxTextRunes {
		text = string([]rune(text)[:MaxTextRunes])
	}
	lines := splitLines(text)
	if t.Title != "" && titleOf(lines) != t.Title {
		return Result{Status: StatusIgnored}
	}
	header := headerPeriod(lines, ref, sent)
	res := Result{}
	found, required, requiredFound := 0, 0, 0
	missing := map[string]bool{}
	for _, f := range t.Fields {
		if f.Required {
			required++
		}
		v, ok := readField(lines, f, ref, header)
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
	case found == 0 && t.Title != "":
		res.Status = StatusUnmatched
		for _, f := range t.Fields {
			if !missing[f.Anchor] {
				missing[f.Anchor] = true
				res.Missing = append(res.Missing, f.Anchor)
			}
		}
	case found == 0:
		res.Status = StatusIgnored
	case requiredFound == required:
		res.Status = StatusRead
	default:
		res.Status = StatusUnmatched
	}
	return res
}

func readField(lines []line, f Field, ref time.Time, header *Period) (Value, bool) {
	for _, l := range lines {
		if len(l.numbers) <= f.Index || l.anchor() != f.Anchor || block(lines, l) != f.Block {
			continue
		}
		n := l.numbers[f.Index]
		unit := n.Unit
		if unit == "" {
			unit = f.Unit
		}
		return Value{Key: f.Key, Value: n.Value, Unit: unit, Period: valuePeriod(lines, l, ref, header)}, true
	}
	return Value{}, false
}

// valuePeriod is the period of a value on line l: the header's as-of date
// unless the line's heading names a period that does not hold it.
func valuePeriod(lines []line, l line, ref time.Time, header *Period) *Period {
	if l.heading >= 0 {
		heading := lines[l.heading].text
		if p, ok := ParsePeriod(heading, ref); ok && (header == nil || !holds(heading, ref, *header)) {
			return &p
		}
	}
	if header == nil {
		return nil
	}
	p := *header
	return &p
}
