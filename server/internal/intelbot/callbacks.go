package intelbot

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	"app.local/server/internal/botapi/wire"
	"app.local/server/internal/botupdates"
	"app.local/server/internal/kb"
)

// Button data is short and versioned: "v1:<verb>:<argument>", at most
// callbackDataMax bytes (the chat core's limit). What does not fit (a long
// list of ids, a search query) is kept in memory under a token for
// tokenTTL; after that, or a restart, the button answers "expired".
const (
	callbackDataMax = 64
	dataVersion     = "v1"
	tokenTTL        = 24 * time.Hour
	tokenBytes      = 6
)

// Verbs of the button data.
const (
	verbIntelRead      = "ri" // mark one security item read
	verbArchRead       = "ra" // mark one architecture item read
	verbReadList       = "rl" // mark the listed security items read
	verbSourceOff      = "so" // drop an architecture source
	verbIntelSourceOff = "is" // turn a chat off as an intelligence source
	verbSetting        = "st" // change a setting
	verbMore           = "pg" // the next search results
	verbSourcesPage    = "np" // another page of /nguon
	verbAddSource      = "ad" // read the next message as a source to add
	verbTriage         = "ai" // ask the reader machine to check an item (triage.go)
	verbReader         = "mr" // choose the machine reading one kind of news (readers.go)
)

// tokenEntry is what a token stands for, for one owner.
type tokenEntry struct {
	owner int64
	ids   []int64
	query string
	until time.Time
}

func data(verb, arg string) string { return dataVersion + ":" + verb + ":" + arg }

func dataIntelRead(id int64) string { return data(verbIntelRead, strconv.FormatInt(id, 10)) }

func dataArchRead(id int64) string { return data(verbArchRead, strconv.FormatInt(id, 10)) }

func dataSourceOff(id int64) string { return data(verbSourceOff, strconv.FormatInt(id, 10)) }

func dataIntelSourceOff(chatID int64) string {
	return data(verbIntelSourceOff, strconv.FormatInt(chatID, 10))
}

func dataSetting(key string) string { return data(verbSetting, key) }

func dataSourcesPage(kind string, page int) string {
	return data(verbSourcesPage, kind+":"+strconv.Itoa(page))
}

// dataReadList names ids in the data when they fit, else under a token.
func (s *Service) dataReadList(owner int64, ids []int64) string {
	parts := make([]string, len(ids))
	for i, id := range ids {
		parts[i] = strconv.FormatInt(id, 10)
	}
	if d := data(verbReadList, strings.Join(parts, ",")); len(d) <= callbackDataMax {
		return d
	}
	return data(verbReadList, "t"+s.keep(tokenEntry{owner: owner, ids: ids}))
}

// dataMore is the "more results" button of a search from offset.
func (s *Service) dataMore(owner int64, query string, offset int) string {
	return data(verbMore, s.keep(tokenEntry{owner: owner, query: query})+":"+strconv.Itoa(offset))
}

// keep stores e under a new token and drops the expired ones.
func (s *Service) keep(e tokenEntry) string {
	b := make([]byte, tokenBytes)
	_, _ = rand.Read(b) // crypto/rand.Read never fails
	token := hex.EncodeToString(b)
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.cfg.Now()
	for k, v := range s.tokens {
		if now.After(v.until) {
			delete(s.tokens, k)
		}
	}
	e.until = now.Add(tokenTTL)
	s.tokens[token] = e
	return token
}

// lookup returns the entry of token for owner; false when it expired or is
// someone else's.
func (s *Service) lookup(owner int64, token string) (tokenEntry, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.tokens[token]
	if !ok || e.owner != owner || s.cfg.Now().After(e.until) {
		return tokenEntry{}, false
	}
	return e, true
}

// parseData splits button data into its verb and argument.
func parseData(d string) (verb, arg string, ok bool) {
	rest, ok := strings.CutPrefix(d, dataVersion+":")
	if !ok {
		return "", "", false
	}
	verb, arg, _ = strings.Cut(rest, ":")
	return verb, arg, verb != ""
}

// parseID reads a positive id.
func parseID(arg string) (int64, bool) {
	id, err := strconv.ParseInt(arg, 10, 64)
	return id, err == nil && id > 0
}

// press is one button press being handled.
type press struct {
	updateID int64
	cb       *wire.Callback
	c        copyText
	viewer   kb.Viewer
}

// onButton handles a press: the owner check, the action, then the answer
// (a short line for a failure, nothing otherwise).
func (s *Service) onButton(ctx context.Context, updateID int64, cb *wire.Callback) error {
	c, err := s.copyFor(ctx, cb.From.ID)
	if err != nil {
		return err
	}
	answer := ""
	ok, line, err := s.access(ctx, cb.From.ID, c)
	switch {
	case err != nil:
		return err
	case !ok:
		answer = line
	default:
		p := press{updateID: updateID, cb: cb, c: c, viewer: kb.Viewer{UserID: cb.From.ID}}
		if answer, err = s.dispatch(ctx, p); err != nil {
			return err
		}
	}
	err = s.cfg.API.AnswerAsSystemBot(ctx, s.botID, cb.ID, answer)
	if errors.Is(err, botupdates.ErrCallbackNotFound) {
		return nil
	}
	return err
}

// dispatch runs the action of the press and returns the answer line.
func (s *Service) dispatch(ctx context.Context, p press) (string, error) {
	verb, arg, ok := parseData(p.cb.Data)
	if !ok {
		return "", nil
	}
	switch verb {
	case verbIntelRead:
		return s.pressIntelRead(ctx, p, arg)
	case verbArchRead:
		return s.pressArchRead(ctx, p, arg)
	case verbReadList:
		return s.pressReadList(ctx, p, arg)
	case verbSourceOff:
		return s.pressSourceOff(ctx, p, arg)
	case verbIntelSourceOff:
		return s.pressIntelSourceOff(ctx, p, arg)
	case verbSetting:
		return s.pressSetting(ctx, p, arg)
	case verbMore:
		return s.pressMore(ctx, p, arg)
	case verbSourcesPage:
		return s.pressSourcesPage(ctx, p, arg)
	case verbTriage:
		return s.pressTriage(ctx, p, arg)
	case verbReader:
		return s.pressReader(ctx, p, arg)
	case verbAddSource:
		s.setPending(p.viewer.UserID, true)
		_, err := s.send(ctx, p.cb.Message.Chat.ID, randomID("update", p.updateID), p.c.addSourceAsk, nil)
		return "", err
	default:
		return "", nil
	}
}

// notFound turns kb.ErrNotFound into the answer line; other errors pass.
func notFound(err error, line string) (string, error) {
	if errors.Is(err, kb.ErrNotFound) {
		return line, nil
	}
	return "", err
}

func (s *Service) pressIntelRead(ctx context.Context, p press, arg string) (string, error) {
	id, ok := parseID(arg)
	if !ok {
		return p.c.answerNotFound, nil
	}
	if _, err := s.cfg.KB.GetIntel(ctx, p.viewer, id); err != nil {
		return notFound(err, p.c.answerNotFound)
	}
	if err := s.cfg.KB.MarkIntelRead(ctx, p.viewer, id, ""); err != nil {
		return notFound(err, p.c.answerNotFound)
	}
	return "", s.markPressed(ctx, p, p.c.doneRead)
}

func (s *Service) pressArchRead(ctx context.Context, p press, arg string) (string, error) {
	id, ok := parseID(arg)
	if !ok {
		return p.c.answerNotFound, nil
	}
	if _, err := s.cfg.KB.GetArchItem(ctx, p.viewer, id); err != nil {
		return notFound(err, p.c.answerNotFound)
	}
	if _, err := s.cfg.KB.MarkArchItemsRead(ctx, p.viewer, []int64{id}, false, ""); err != nil {
		return notFound(err, p.c.answerNotFound)
	}
	return "", s.markPressed(ctx, p, p.c.doneRead)
}

// pressReadList marks exactly the items the list names read, after
// checking every one is the presser's, and removes the list's read buttons.
func (s *Service) pressReadList(ctx context.Context, p press, arg string) (string, error) {
	var ids []int64
	if token, ok := strings.CutPrefix(arg, "t"); ok {
		e, found := s.lookup(p.viewer.UserID, token)
		if !found {
			return p.c.answerExpired, nil
		}
		ids = e.ids
	} else {
		for _, part := range strings.Split(arg, ",") {
			id, ok := parseID(part)
			if !ok {
				return p.c.answerNotFound, nil
			}
			ids = append(ids, id)
		}
	}
	for _, id := range ids {
		if _, err := s.cfg.KB.GetIntel(ctx, p.viewer, id); err != nil {
			return notFound(err, p.c.answerNotFound)
		}
	}
	for _, id := range ids {
		if err := s.cfg.KB.MarkIntelRead(ctx, p.viewer, id, ""); err != nil {
			return notFound(err, p.c.answerNotFound)
		}
	}
	m := p.cb.Message
	markup := withoutButtons(m.ReplyMarkup, func(b wire.InlineButton) bool {
		v, _, _ := parseData(deref(b.CallbackData))
		return v == verbIntelRead || v == verbReadList
	})
	return "", s.edit(ctx, m.Chat.ID, m.Seq, appendLine(m.Text, p.c.doneReadAll), markup)
}

// pressSourceOff drops an architecture source: the owner's decision, which
// the Advisor never reverses.
func (s *Service) pressSourceOff(ctx context.Context, p press, arg string) (string, error) {
	id, ok := parseID(arg)
	if !ok {
		return p.c.answerSourceNotFound, nil
	}
	if _, err := s.cfg.KB.OverrideArchSource(ctx, p.viewer, id, kb.ArchDrop, ""); err != nil {
		return notFound(err, p.c.answerSourceNotFound)
	}
	return "", s.markPressed(ctx, p, p.c.doneMuted)
}

// pressIntelSourceOff turns one of the owner's intelligence sources off.
func (s *Service) pressIntelSourceOff(ctx context.Context, p press, arg string) (string, error) {
	chatID, ok := parseID(arg)
	if !ok {
		return p.c.answerSourceNotFound, nil
	}
	list, err := s.cfg.KB.IntelSources(ctx, p.viewer)
	if err != nil {
		return "", err
	}
	if !slices.ContainsFunc(list.Sources, func(src kb.IntelSource) bool { return src.ChatID == chatID }) {
		return p.c.answerSourceNotFound, nil
	}
	if _, err := s.cfg.KB.SetIntelSource(ctx, p.viewer, kb.IntelSourceInput{ChatID: chatID}, false, ""); err != nil {
		return notFound(err, p.c.answerSourceNotFound)
	}
	return "", s.markPressed(ctx, p, p.c.doneMuted)
}

// markPressed edits the pressed message: the pressed button goes and a
// line says what was done (with the item's number in a numbered list).
func (s *Service) markPressed(ctx context.Context, p press, done string) error {
	m := p.cb.Message
	var label string
	markup := withoutButtons(m.ReplyMarkup, func(b wire.InlineButton) bool {
		if deref(b.CallbackData) != p.cb.Data {
			return false
		}
		label = b.Text
		return true
	})
	if n, ok := listNumber(label); ok {
		done += " · " + n
	}
	return s.edit(ctx, m.Chat.ID, m.Seq, appendLine(m.Text, done), markup)
}

// listNumber is the item number of a list button ("✓ 3", "🔇 3").
func listNumber(label string) (string, bool) {
	_, n, ok := strings.Cut(label, " ")
	if !ok {
		return "", false
	}
	if _, err := strconv.Atoi(n); err != nil {
		return "", false
	}
	return n, true
}

// appendLine adds done under text, once.
func appendLine(text, done string) string {
	if strings.HasSuffix(text, "\n"+done) {
		return text
	}
	return cut(text, messageMax-len([]rune(done))-2) + "\n\n" + done
}

// withoutButtons is m without the buttons drop picks; nil when none stays.
func withoutButtons(m *wire.ReplyMarkup, drop func(wire.InlineButton) bool) *wire.ReplyMarkup {
	if m == nil {
		return nil
	}
	var rows [][]wire.InlineButton
	for _, row := range m.InlineKeyboard {
		var kept []wire.InlineButton
		for _, b := range row {
			if !drop(b) {
				kept = append(kept, b)
			}
		}
		rows = append(rows, kept)
	}
	return keyboard(rows...)
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// pressMore sends the next page of a search.
func (s *Service) pressMore(ctx context.Context, p press, arg string) (string, error) {
	token, rawOffset, _ := strings.Cut(arg, ":")
	e, ok := s.lookup(p.viewer.UserID, token)
	offset, err := strconv.Atoi(rawOffset)
	if !ok || err != nil || offset < 0 {
		return p.c.answerExpired, nil
	}
	m := p.cb.Message
	// The pressed message keeps its results, without the button.
	if err := s.edit(ctx, m.Chat.ID, m.Seq, m.Text, withoutButtons(m.ReplyMarkup, func(wire.InlineButton) bool { return true })); err != nil {
		return "", err
	}
	return "", s.sendSearch(ctx, p.viewer.UserID, m.Chat.ID, randomID("update", p.updateID), p.c, e.query, offset)
}

// pressSourcesPage shows another page of a /nguon list in place.
func (s *Service) pressSourcesPage(ctx context.Context, p press, arg string) (string, error) {
	kind, rawPage, _ := strings.Cut(arg, ":")
	page, err := strconv.Atoi(rawPage)
	if err != nil || page < 0 {
		return "", nil
	}
	var text string
	var markup *wire.ReplyMarkup
	switch kind {
	case sourcesIntel:
		text, markup, err = s.intelSourcesPage(ctx, p.viewer, p.c, page)
	case sourcesArch:
		text, markup, err = s.archSourcesPage(ctx, p.viewer, p.c, page)
	default:
		return "", nil
	}
	if err != nil {
		return "", err
	}
	m := p.cb.Message
	return "", s.edit(ctx, m.Chat.ID, m.Seq, text, markup)
}

// pressSetting changes one setting and shows the settings again in place.
func (s *Service) pressSetting(ctx context.Context, p press, key string) (string, error) {
	st, err := s.loadSettings(ctx, p.viewer.UserID)
	if err != nil {
		return "", err
	}
	if !st.apply(key) {
		return "", nil
	}
	if err := s.saveSettings(ctx, p.viewer.UserID, st); err != nil {
		return "", err
	}
	text, markup := p.c.settingsMessage(st)
	m := p.cb.Message
	return "", s.edit(ctx, m.Chat.ID, m.Seq, text, markup)
}
