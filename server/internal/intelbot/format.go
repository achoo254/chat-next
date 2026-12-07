package intelbot

import (
	"fmt"
	"net/url"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"

	"app.local/server/internal/botapi/wire"
	"app.local/server/internal/entities"
	"app.local/server/internal/kb"
)

// The news texts were written by strangers. The bot sends them as plain
// text: no markdown is parsed, and plain links, e-mails, @mentions and
// #hashtags in them are broken with an invisible word joiner so the chat
// core does not turn them into entities (it detects them in every plain
// message). Links of the architecture items go only through url buttons,
// and only http and https.

const (
	// messageMax bounds a message, below the chat's message length limit.
	messageMax = 4000
	// hotTextMax bounds the text of one hot item.
	hotTextMax = 1500
	// listTextMax bounds the excerpt of one item in a list.
	listTextMax = 280
	// archSummaryMax bounds the summary of one architecture item message.
	archSummaryMax = 900
	// reasonMax bounds the Advisor's reason for a new source.
	reasonMax = 300
	// hostsShown and cvesShown bound the lists under a hot item.
	hostsShown = 5
	cvesShown  = 5
	// defangRounds bounds the passes of defang.
	defangRounds = 8
	// wordJoiner is invisible and ends a detected link or name.
	wordJoiner = '⁠'
)

// clean makes stranger-written text safe to send: control characters (but
// line breaks) as spaces, trimmed, cut to maxRunes characters with "…",
// and defanged.
func clean(text string, maxRunes int) string {
	if !utf8.ValidString(text) {
		text = strings.ToValidUTF8(text, "")
	}
	text = strings.TrimSpace(strings.Map(func(r rune) rune {
		if r != '\n' && unicode.IsControl(r) {
			return ' '
		}
		return r
	}, text))
	return defang(cut(text, maxRunes))
}

// cut is text cut to at most maxRunes characters, "…" marking a cut.
func cut(text string, maxRunes int) string {
	if utf8.RuneCountInString(text) <= maxRunes {
		return text
	}
	return strings.TrimSpace(string([]rune(text)[:maxRunes-1])) + "…"
}

// defang breaks every link, e-mail, mention and hashtag the chat core would
// detect in text (entities.Detect) with a word joiner, so the text stays
// plain. Breaking one candidate can expose a shorter one (a.b.example),
// hence the passes; text still detected after them loses its dots and @.
func defang(text string) string {
	for range defangRounds {
		found := entities.Detect(text, nil, "", 1000)
		if len(found) == 0 {
			return text
		}
		units := utf16.Encode([]rune(text))
		// From the end, so earlier offsets stay valid.
		for i := len(found) - 1; i >= 0; i-- {
			at := breakPoint(units, found[i])
			units = append(units[:at], append([]uint16{wordJoiner}, units[at:]...)...)
		}
		text = string(utf16.Decode(units))
	}
	if len(entities.Detect(text, nil, "", 1)) == 0 {
		return text
	}
	return strings.NewReplacer(".", "․", "@", "＠", "#", "＃").Replace(text)
}

// breakPoint is where a word joiner breaks the detected entity f of units:
// after "scheme:" of a link with a scheme, before the last dot of a bare
// domain or an e-mail's domain, after the @ or # of a mention or hashtag.
func breakPoint(units []uint16, f entities.Found) int {
	span := string(utf16.Decode(units[f.Offset : f.Offset+f.Length]))
	switch f.Kind {
	case entities.KindMention, entities.KindHashtag:
		return f.Offset + 1
	case entities.KindURL:
		if i := strings.Index(span, "://"); i >= 0 {
			return f.Offset + len(utf16.Encode([]rune(span[:i+1])))
		}
	}
	host := span
	if i := strings.IndexAny(host, "/:?#"); i >= 0 {
		host = host[:i]
	}
	if i := strings.LastIndex(host, "."); i > 0 {
		return f.Offset + len(utf16.Encode([]rune(host[:i])))
	}
	return f.Offset + 1
}

// webURL returns raw when it is an absolute http or https URL with a host
// and no user info, the only links a button may carry; "" otherwise.
func webURL(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
		return ""
	}
	return u.String()
}

// joinLines joins the non-empty lines and cuts the message to messageMax.
func joinLines(lines ...string) string {
	kept := lines[:0:0]
	for _, l := range lines {
		if l != "" {
			kept = append(kept, l)
		}
	}
	return cut(strings.Join(kept, "\n"), messageMax)
}

// callbackButton is a button that sends data to the bot.
func callbackButton(text, data string) wire.InlineButton {
	return wire.InlineButton{Text: text, CallbackData: &data}
}

// urlButton is a button opening link.
func urlButton(text, link string) wire.InlineButton {
	return wire.InlineButton{Text: text, URL: &link}
}

// Inline keyboards use the width of the chat: buttons share rows, filled
// in order by the width of their labels.
const (
	// rowWidthMax bounds the width of a row: its labels plus buttonPad
	// for each button.
	rowWidthMax = 42
	buttonPad   = 2
	// A row of short labels ("✓ 3", "🔇 12") takes up to shortPerRow
	// buttons; any other row up to normalPerRow.
	shortLabelMax = 4
	shortPerRow   = 5
	normalPerRow  = 4
)

// keyboard is an inline keyboard of groups of buttons, each group packed
// into rows of its own (packRows); nil when no group has a button.
func keyboard(groups ...[]wire.InlineButton) *wire.ReplyMarkup {
	var rows [][]wire.InlineButton
	for _, g := range groups {
		rows = append(rows, packRows(g)...)
	}
	if len(rows) == 0 {
		return nil
	}
	return &wire.ReplyMarkup{InlineKeyboard: rows}
}

// packRows lays buttons out in order, as many a row as fit: the labels'
// width with buttonPad each at most rowWidthMax, and at most shortPerRow
// buttons when every label of the row is short, normalPerRow otherwise.
func packRows(buttons []wire.InlineButton) [][]wire.InlineButton {
	var rows [][]wire.InlineButton
	var row []wire.InlineButton
	width, allShort := 0, true
	for _, b := range buttons {
		w := labelWidth(b.Text)
		short := allShort && w <= shortLabelMax
		limit := normalPerRow
		if short {
			limit = shortPerRow
		}
		if len(row) > 0 && (len(row) >= limit || width+w+buttonPad > rowWidthMax) {
			rows = append(rows, row)
			row, width, short = nil, 0, w <= shortLabelMax
		}
		row = append(row, b)
		width += w + buttonPad
		allShort = short
	}
	if len(row) > 0 {
		rows = append(rows, row)
	}
	return rows
}

// labelWidth is how wide a label shows: CJK and full-width characters
// count twice.
func labelWidth(label string) int {
	n := 0
	for _, r := range label {
		n++
		if unicode.Is(unicode.Han, r) || (r >= 0x3000 && r <= 0x303f) || (r >= 0xff00 && r <= 0xffef) {
			n++
		}
	}
	return n
}

// intelMeta is the line of facts under a security item: groups, trust and,
// for hot ones, the band.
func (c copyText) intelMeta(it kb.IntelItem) string {
	parts := []string{fmt.Sprintf(c.groupsF, it.ChatCount)}
	if it.Trust == kb.IntelSourced {
		parts = append(parts, c.trustSourced)
	} else {
		parts = append(parts, c.trustUnverified)
	}
	return strings.Join(parts, " · ")
}

// intelText is the text of an item, or the unreadable mark.
func (c copyText) intelText(it kb.IntelItem, maxRunes int) string {
	if it.Unreadable || strings.TrimSpace(it.Text) == "" {
		return c.unreadable
	}
	return clean(it.Text, maxRunes)
}

// hotMessage is the message of one hot security item; ai adds the button
// asking the owner's reader machine to check it.
func (c copyText) hotMessage(it kb.IntelItem, ai bool) (string, *wire.ReplyMarkup) {
	var cves, hosts string
	if len(it.CVEs) > 0 {
		cves = fmt.Sprintf(c.cvesF, clean(strings.Join(it.CVEs[:min(len(it.CVEs), cvesShown)], ", "), 200))
	}
	if len(it.LinkHosts) > 0 {
		hosts = fmt.Sprintf(c.hostsF, clean(strings.Join(it.LinkHosts[:min(len(it.LinkHosts), hostsShown)], ", "), 300))
	}
	text := paragraphs(c.hotHead, c.intelText(it, hotTextMax), joinLines(c.intelMeta(it), cves, hosts))
	row := []wire.InlineButton{callbackButton(c.btnRead, dataIntelRead(it.ID))}
	if ai {
		row = append(row, callbackButton(c.btnAI, dataTriage(triageIntel, it.ID)))
	}
	return text, keyboard(row)
}

// intelListMessage is a numbered list of security items with a read
// button per unread item (five a row) and a "mark all read" button for the
// unread ones.
func (c copyText) intelListMessage(head string, items []kb.IntelItem, readAllData func([]int64) string) (string, *wire.ReplyMarkup) {
	lines := []string{head}
	var buttons []wire.InlineButton
	var unread []int64
	for i, it := range items {
		n := i + 1
		mark := ""
		if it.ReadAt != nil {
			mark = "✓ "
		}
		if it.Band == kb.IntelHot {
			mark += "🔥 "
		}
		lines = append(lines, "", fmt.Sprintf("%d. %s%s", n, mark, c.intelText(it, listTextMax)), "    "+c.intelMeta(it))
		if it.ReadAt == nil {
			buttons = append(buttons, callbackButton(fmt.Sprintf("✓ %d", n), dataIntelRead(it.ID)))
			unread = append(unread, it.ID)
		}
	}
	if len(unread) > 1 {
		buttons = append(buttons, callbackButton(c.btnReadAll, readAllData(unread)))
	}
	return joinListLines(lines), keyboard(buttons)
}

// paragraphs joins the non-empty parts with a blank line and cuts the
// message to messageMax.
func paragraphs(parts ...string) string {
	kept := parts[:0:0]
	for _, p := range parts {
		if p != "" {
			kept = append(kept, p)
		}
	}
	return cut(strings.Join(kept, "\n\n"), messageMax)
}

// joinListLines joins list lines, keeping their blank separators.
func joinListLines(lines []string) string {
	return cut(strings.Join(lines, "\n"), messageMax)
}

// archMessage is the message of one architecture item: read, the original
// article (http or https only), when one source brought it, turning that
// source off, and with ai asking the owner's reader machine to check it.
func (c copyText) archMessage(it kb.ArchItem, ai bool) (string, *wire.ReplyMarkup) {
	title, summary := c.unreadable, ""
	if !it.Unreadable {
		title, summary = clean(it.Title, 200), clean(it.Summary, archSummaryMax)
	}
	meta := []string{}
	if it.PrimaryHost != "" {
		meta = append(meta, clean(it.PrimaryHost, 100))
	}
	if kind, ok := c.archKinds[it.Kind]; ok {
		meta = append(meta, kind)
	}
	meta = append(meta, fmt.Sprintf(c.archScoreF, it.Score))
	text := paragraphs("🏗 "+title, summary, strings.Join(meta, " · "))
	row := []wire.InlineButton{callbackButton(c.btnRead, dataArchRead(it.ID))}
	if link := webURL(it.PrimaryURL); link != "" {
		row = append(row, urlButton(c.btnOriginal, link))
	}
	if len(it.SourceIDs) == 1 {
		row = append(row, callbackButton(c.btnMute, dataSourceOff(it.SourceIDs[0])))
	}
	if ai {
		row = append(row, callbackButton(c.btnAI, dataTriage(triageArch, it.ID)))
	}
	return text, keyboard(row)
}

// archLine is one architecture item in a search result.
func (c copyText) archLine(it kb.ArchItem) string {
	if it.Unreadable {
		return c.unreadable
	}
	return clean(it.Title, 160) + " — " + clean(it.Summary, listTextMax-160)
}
