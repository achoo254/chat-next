package reader

import (
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

// Label normalises the words that name a number (an anchor) or a block (a
// heading): NFC and lowercase; every rune that is not a letter, a mark, a
// digit or a space (emoji, bullets, punctuation, arrows) becomes a space;
// words holding a digit (T11, 11/2026, Q4) are dropped, so a label stays
// the same from one period to the next; spaces collapse.
func Label(s string) string {
	s = norm.NFC.String(strings.ToLower(s))
	cleaned := strings.Map(func(r rune) rune {
		if unicode.IsLetter(r) || unicode.Is(unicode.Mn, r) || unicode.IsDigit(r) {
			return r
		}
		return ' '
	}, s)
	words := strings.Fields(cleaned)
	kept := words[:0]
	for _, w := range words {
		if !strings.ContainsFunc(w, unicode.IsDigit) {
			kept = append(kept, w)
		}
	}
	return strings.Join(kept, " ")
}

// IsHeading reports whether a line opens a block: it holds no number token,
// does not start with a bullet, has at least three letters, and it starts
// with "#", ends with ":", is mostly capitals (60% of its letters or more),
// is in capitals up to its first "(" with no ":" outside parentheses
// ("🔧 DỊCH VỤ (hôm qua)"), or names a period ("KPI tháng 11/2026").
func IsHeading(line string) bool {
	if len(Numbers(line)) > 0 {
		return false
	}
	trimmed := strings.TrimSpace(line)
	if startsWithBullet(trimmed) {
		return false
	}
	letters, upper := countLetters(trimmed)
	if letters < 3 {
		return false
	}
	if strings.HasPrefix(trimmed, "#") || strings.HasSuffix(trimmed, ":") || upper*10 >= letters*6 {
		return true
	}
	head, _, _ := strings.Cut(trimmed, "(")
	headLetters, headUpper := countLetters(head)
	if headLetters >= 3 && headUpper == headLetters && !colonOutsideParens(trimmed) {
		return true
	}
	_, ok := ParsePeriod(line, time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC))
	return ok
}

func countLetters(s string) (letters, upper int) {
	for _, r := range s {
		if unicode.IsLetter(r) {
			letters++
			if unicode.IsUpper(r) {
				upper++
			}
		}
	}
	return letters, upper
}

// bulletGlyphs start a list item; "-", "*" and "+" do when a space follows.
const (
	bulletGlyphs     = "•◦▪▫‣·●○■□►▸▶➤➢→–—"
	bulletWithSpaces = "-*+"
)

func startsWithBullet(trimmed string) bool {
	runes := []rune(trimmed)
	if len(runes) == 0 {
		return false
	}
	if strings.ContainsRune(bulletGlyphs, runes[0]) {
		return true
	}
	return strings.ContainsRune(bulletWithSpaces, runes[0]) && len(runes) > 1 && unicode.IsSpace(runes[1])
}

func colonOutsideParens(s string) bool {
	depth := 0
	for _, r := range s {
		switch {
		case r == '(':
			depth++
		case r == ')' && depth > 0:
			depth--
		case r == ':' && depth == 0:
			return true
		}
	}
	return false
}

// Period is a period named in a heading: Kind "day", "month" or
// "quarter", starting on Year-Month-Day (a range is the day it starts).
// A message's header gives a day period on its as-of date instead
// (asOf).
type Period struct {
	Kind             string
	Year, Month, Day int
}

const (
	before        = `(?:^|[^\p{L}\p{N}])`
	after         = `(?:$|[^\p{L}\p{N}/])`
	beforeNoSlash = `(?:^|[^\p{L}\p{N}/])`
)

var (
	rangeRE       = regexp.MustCompile(beforeNoSlash + `(\d{1,2})/(\d{1,2})(?:/(\d{4}))?[ \t]*(?:-|–|—|đến|tới)[ \t]*(\d{1,2})/(\d{1,2})(?:/(\d{4}))?` + after)
	dateRE        = regexp.MustCompile(beforeNoSlash + `(\d{1,2})/(\d{1,2})/(\d{4})` + after)
	quarterYearRE = regexp.MustCompile(before + `(?:quý|q)[ \t]*([1-4])(?:[ \t]*/[ \t]*|[ \t]+năm[ \t]+|[ \t]+)(\d{4})` + after)
	quarterRE     = regexp.MustCompile(before + `(?:quý|q)[ \t]*([1-4])` + after)
	monthYearRE   = regexp.MustCompile(beforeNoSlash + `(?:tháng[ \t]*|t)?(\d{1,2})/(\d{4})` + after)
	monthRE       = regexp.MustCompile(before + `(?:tháng[ \t]*|t)(\d{1,2})` + after)
	dayMonthRE    = regexp.MustCompile(beforeNoSlash + `(\d{1,2})/(\d{1,2})` + after)
)

// ParsePeriod finds the period a heading names. Without a year, the year
// is ref's, or the one before when that would put the period after ref.
// Patterns are tried in order: a range (23/11–30/11), a date (30/11/2026),
// a quarter (quý 4/2026, Q4), a month with a year (tháng 11/2026, T11/2026,
// 11/2026), a month (tháng 11, T11), a day (23/11).
func ParsePeriod(heading string, ref time.Time) (Period, bool) {
	p, _, ok := parseSpan(heading, ref)
	return p, ok
}

// asOf is the date a header line's values are as of, as a day period: the
// date it names; for a range, the day before the message was sent (ref is
// its send day in Asia/Saigon) when sent, else the range's end. A bot sends
// a range report the day after its figures close, which may be days after
// the range ends (a weekly sent Monday holds the month-to-date of Sunday):
// the later of the range end and the day before sending, never after that
// day, is always the day before sending.
func asOf(header string, ref time.Time, sent bool) (Period, bool) {
	p, last, ok := parseSpan(header, ref)
	if !ok {
		return Period{}, false
	}
	if p.Kind != "day" {
		return p, true
	}
	if _, _, rangeEnd := parseStart(header, ref); rangeEnd != nil && sent {
		last = time.Date(ref.Year(), ref.Month(), ref.Day()-1, 0, 0, 0, 0, time.UTC)
	}
	p.Year, p.Month, p.Day = last.Year(), int(last.Month()), last.Day()
	return p, true
}

// holds reports whether the period a heading names (its whole range, month
// or quarter) holds a day.
func holds(heading string, ref time.Time, day Period) bool {
	p, last, ok := parseSpan(heading, ref)
	if !ok {
		return false
	}
	d := time.Date(day.Year, time.Month(day.Month), day.Day, 0, 0, 0, 0, time.UTC)
	first := time.Date(p.Year, time.Month(p.Month), p.Day, 0, 0, 0, 0, time.UTC)
	return !d.Before(first) && !d.After(last)
}

// parseSpan is ParsePeriod with the last day of the period: the day itself,
// the end of a range (in the start's year, or the next when it falls
// earlier in the calendar; the start's day when the end is not a date),
// the last day of a month or a quarter.
func parseSpan(heading string, ref time.Time) (Period, time.Time, bool) {
	p, ok, rangeEnd := parseStart(heading, ref)
	if !ok {
		return Period{}, time.Time{}, false
	}
	first := time.Date(p.Year, time.Month(p.Month), p.Day, 0, 0, 0, 0, time.UTC)
	switch p.Kind {
	case "month":
		return p, first.AddDate(0, 1, -1), true
	case "quarter":
		return p, first.AddDate(0, 3, -1), true
	}
	if rangeEnd == nil {
		return p, first, true
	}
	em, ed := rangeEnd[0], rangeEnd[1]
	ey := p.Year
	if em < p.Month || em == p.Month && ed < p.Day {
		ey++
	}
	if em < 1 || em > 12 || ed < 1 || ed > daysIn(ey, em) {
		return p, first, true
	}
	return p, time.Date(ey, time.Month(em), ed, 0, 0, 0, 0, time.UTC), true
}

// parseStart finds the period a heading names and, for a range, the month
// and day it ends on.
func parseStart(heading string, ref time.Time) (Period, bool, []int) {
	s := norm.NFC.String(strings.ToLower(heading))
	num := func(v string) int {
		n, err := strconv.Atoi(v)
		if err != nil {
			return 0
		}
		return n
	}
	day := func(y, m, d int, hasYear bool) (Period, bool) {
		if !hasYear {
			y = ref.Year()
			if m > int(ref.Month()) || m == int(ref.Month()) && d > ref.Day() {
				y--
			}
		}
		if m < 1 || m > 12 || d < 1 || d > daysIn(y, m) {
			return Period{}, false
		}
		return Period{Kind: "day", Year: y, Month: m, Day: d}, true
	}
	month := func(y, m int, hasYear bool) (Period, bool) {
		if !hasYear {
			y = ref.Year()
			if m > int(ref.Month()) {
				y--
			}
		}
		if m < 1 || m > 12 {
			return Period{}, false
		}
		return Period{Kind: "month", Year: y, Month: m, Day: 1}, true
	}
	quarter := func(y, q int, hasYear bool) (Period, bool) {
		if !hasYear {
			y = ref.Year()
			if (q-1)*3+1 > int(ref.Month()) {
				y--
			}
		}
		return Period{Kind: "quarter", Year: y, Month: (q-1)*3 + 1, Day: 1}, true
	}
	if m := rangeRE.FindStringSubmatch(s); m != nil {
		var p Period
		var ok bool
		switch {
		case m[3] != "":
			p, ok = day(num(m[3]), num(m[2]), num(m[1]), true)
		case m[6] != "":
			// Only the end has a year: a range across New Year starts in
			// the year before.
			y := num(m[6])
			if num(m[2]) > num(m[5]) || num(m[2]) == num(m[5]) && num(m[1]) > num(m[4]) {
				y--
			}
			p, ok = day(y, num(m[2]), num(m[1]), true)
		default:
			p, ok = day(0, num(m[2]), num(m[1]), false)
		}
		return p, ok, []int{num(m[5]), num(m[4])}
	}
	if m := dateRE.FindStringSubmatch(s); m != nil {
		p, ok := day(num(m[3]), num(m[2]), num(m[1]), true)
		return p, ok, nil
	}
	if m := quarterYearRE.FindStringSubmatch(s); m != nil {
		p, ok := quarter(num(m[2]), num(m[1]), true)
		return p, ok, nil
	}
	if m := quarterRE.FindStringSubmatch(s); m != nil {
		p, ok := quarter(0, num(m[1]), false)
		return p, ok, nil
	}
	if m := monthYearRE.FindStringSubmatch(s); m != nil {
		p, ok := month(num(m[2]), num(m[1]), true)
		return p, ok, nil
	}
	if m := monthRE.FindStringSubmatch(s); m != nil {
		p, ok := month(0, num(m[1]), false)
		return p, ok, nil
	}
	if m := dayMonthRE.FindStringSubmatch(s); m != nil {
		p, ok := day(0, num(m[2]), num(m[1]), false)
		return p, ok, nil
	}
	return Period{}, false, nil
}

func daysIn(year, month int) int {
	return time.Date(year, time.Month(month)+1, 0, 0, 0, 0, 0, time.UTC).Day()
}

// Align returns the first day of the metric period ("day", "week" from
// Monday, "month", "quarter"; "point" keeps the day) holding y-m-d.
func Align(year, month, day int, period string) (int, int, int) {
	d := time.Date(year, time.Month(month), day, 0, 0, 0, 0, time.UTC)
	switch period {
	case "week":
		d = d.AddDate(0, 0, -((int(d.Weekday()) + 6) % 7))
	case "month":
		d = time.Date(year, time.Month(month), 1, 0, 0, 0, 0, time.UTC)
	case "quarter":
		d = time.Date(year, time.Month((month-1)/3*3+1), 1, 0, 0, 0, 0, time.UTC)
	}
	return d.Year(), int(d.Month()), d.Day()
}
