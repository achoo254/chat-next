package format

import (
	"strings"
	"unicode"
	"unicode/utf8"

	appv1 "app.local/server/gen/app/v1"
)

// CommonMark reads the Markdown that people and AI write every day
// (spec/bot-api/format.md, "commonmark"):
//
//	**bold**  *italic*  _italic_  ~~strike~~  `code`  [text](url)
//	# heading (bold line)  - item / * item (a bullet)  ```lang fenced code```
//
// Unlike Markdown it is forgiving: a marker with no partner, a link to a
// scheme outside the allowlist or any other thing it does not know stays as
// the text it was, and it never answers an error but for text that is not
// valid. Formatting is read one line at a time, so it never crosses a line.
func CommonMark(src string, opts Options) (string, []*appv1.MessageEntity, error) {
	if err := checkSource(src); err != nil {
		return "", nil, err
	}
	b := &builder{}
	lines := strings.Split(strings.ReplaceAll(src, "\r\n", "\n"), "\n")
	for n := 0; n < len(lines); n++ {
		if n > 0 {
			b.writeRune('\n')
		}
		line := lines[n]
		if fence, ok := strings.CutPrefix(strings.TrimSpace(line), "```"); ok {
			n = cmFence(b, lines, n, fence)
			continue
		}
		cmLine(b, line, opts)
	}
	return b.text.String(), b.ents, nil
}

// cmFence writes the fenced block opened on lines[open] as one pre entity
// and returns the index of its closing line (the last line if it is never
// closed). The text after the opening fence is the language when it is a
// valid name.
func cmFence(b *builder, lines []string, open int, info string) int {
	lang := strings.TrimSpace(info)
	if !validLanguage(lang) {
		lang = ""
	}
	end := len(lines) - 1
	for j := open + 1; j < len(lines); j++ {
		if strings.HasPrefix(strings.TrimSpace(lines[j]), "```") {
			end = j
			break
		}
	}
	last := end
	if strings.HasPrefix(strings.TrimSpace(lines[end]), "```") && end > open {
		last = end - 1
	}
	start := b.units
	for j := open + 1; j <= last; j++ {
		if j > open+1 {
			b.writeRune('\n')
		}
		for _, r := range lines[j] {
			b.writeRune(r)
		}
	}
	if e := b.entity(appv1.EntityType_ENTITY_TYPE_PRE, start); e != nil {
		e.Language = lang
	}
	return end
}

// cmLine writes one line: a heading is bold, a list item starts with a bullet.
func cmLine(b *builder, line string, opts Options) {
	if level := headingLevel(line); level > 0 {
		start := b.units
		cmInline(b, strings.TrimSpace(line[level:]), opts)
		b.entity(appv1.EntityType_ENTITY_TYPE_BOLD, start)
		return
	}
	trimmed := strings.TrimLeft(line, " \t")
	if len(trimmed) > 2 && strings.ContainsRune("-*+", rune(trimmed[0])) && (trimmed[1] == ' ' || trimmed[1] == '\t') {
		for _, r := range line[:len(line)-len(trimmed)] + "• " {
			b.writeRune(r)
		}
		cmInline(b, strings.TrimLeft(trimmed[2:], " \t"), opts)
		return
	}
	cmInline(b, line, opts)
}

// headingLevel is the number of '#' that open a heading line (1 to 6 followed
// by a space), or 0 when the line is not one.
func headingLevel(line string) int {
	n := 0
	for n < len(line) && line[n] == '#' {
		n++
	}
	if n == 0 || n > 6 || n >= len(line) || line[n] != ' ' {
		return 0
	}
	return n
}

func isWordRune(r rune) bool { return unicode.IsLetter(r) || unicode.IsDigit(r) }

func runeBefore(s string, i int) rune {
	r, _ := utf8.DecodeLastRuneInString(s[:i])
	return r
}

func runeAt(s string, i int) rune {
	r, _ := utf8.DecodeRuneInString(s[i:])
	return r
}

// cmPair finds the partner of the marker that opens at s[i]: the next
// marker that follows a character that is not a space and, for a single
// marker, does not belong to a doubled one. It returns -1 when there is none.
func cmPair(s string, i int, marker string) int {
	from := i + len(marker)
	if from >= len(s) || s[from] == ' ' || s[from] == '\t' {
		return -1
	}
	for j := from + 1; j+len(marker) <= len(s); j++ {
		if !strings.HasPrefix(s[j:], marker) || s[j-1] == ' ' || s[j-1] == '\t' {
			continue
		}
		if len(marker) == 1 && (s[j-1] == marker[0] || (j+1 < len(s) && s[j+1] == marker[0])) {
			continue
		}
		return j
	}
	return -1
}

// cmSpan writes the text between a marker pair as one entity of kind.
func cmSpan(b *builder, inner string, kind appv1.EntityType, opts Options) {
	start := b.units
	cmInline(b, inner, opts)
	b.entity(kind, start)
}

// cmInline writes one line's inline formatting. Whatever it does not read
// as formatting is written as it is.
func cmInline(b *builder, s string, opts Options) {
	for i := 0; i < len(s); {
		c := s[i]
		switch {
		case c == '\\' && i+1 < len(s) && strings.IndexByte("\\`*_~[]()#-+!>|.", s[i+1]) >= 0:
			b.writeRune(rune(s[i+1]))
			i += 2
			continue
		case c == '`':
			if j := strings.IndexByte(s[i+1:], '`'); j > 0 {
				start := b.units
				for _, r := range s[i+1 : i+1+j] {
					b.writeRune(r)
				}
				b.entity(appv1.EntityType_ENTITY_TYPE_CODE, start)
				i += j + 2
				continue
			}
		case strings.HasPrefix(s[i:], "**"):
			if j := cmPair(s, i, "**"); j > 0 {
				cmSpan(b, s[i+2:j], appv1.EntityType_ENTITY_TYPE_BOLD, opts)
				i = j + 2
				continue
			}
		case strings.HasPrefix(s[i:], "__") && !isWordRune(runeBefore(s, i)):
			if j := cmPair(s, i, "__"); j > 0 && !isWordRune(runeAt(s, min(j+2, len(s)))) {
				cmSpan(b, s[i+2:j], appv1.EntityType_ENTITY_TYPE_BOLD, opts)
				i = j + 2
				continue
			}
		case strings.HasPrefix(s[i:], "~~"):
			if j := cmPair(s, i, "~~"); j > 0 {
				cmSpan(b, s[i+2:j], appv1.EntityType_ENTITY_TYPE_STRIKE, opts)
				i = j + 2
				continue
			}
		case c == '*':
			if j := cmPair(s, i, "*"); j > 0 {
				cmSpan(b, s[i+1:j], appv1.EntityType_ENTITY_TYPE_ITALIC, opts)
				i = j + 1
				continue
			}
		case c == '_' && !isWordRune(runeBefore(s, i)):
			if j := cmPair(s, i, "_"); j > 0 && !isWordRune(runeAt(s, min(j+1, len(s)))) {
				cmSpan(b, s[i+1:j], appv1.EntityType_ENTITY_TYPE_ITALIC, opts)
				i = j + 1
				continue
			}
		case c == '[':
			if n, ok := cmLink(b, s, i, opts); ok {
				i = n
				continue
			}
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		b.writeRune(r)
		i += size
	}
}

// cmLink writes [text](url) at s[i] as a text_link and returns the offset
// after it; ok is false (nothing written) when it is not a link the app allows.
func cmLink(b *builder, s string, i int, opts Options) (int, bool) {
	mid := strings.Index(s[i:], "](")
	if mid < 0 {
		return 0, false
	}
	mid += i
	closeAt := strings.IndexByte(s[mid+2:], ')')
	if closeAt < 0 {
		return 0, false
	}
	closeAt += mid + 2
	url := strings.TrimSpace(s[mid+2 : closeAt])
	if checkURL(0, url, opts) != nil || mid == i+1 {
		return 0, false
	}
	start := b.units
	cmInline(b, s[i+1:mid], opts)
	if e := b.entity(appv1.EntityType_ENTITY_TYPE_TEXT_LINK, start); e != nil {
		e.Url = url
	}
	return closeAt + 1, true
}
