package intelbot

import (
	"context"
	"fmt"
	"strings"

	"app.local/server/internal/botapi/wire"
	"app.local/server/internal/kb"
)

// /nguon lists the owner's sources in two messages, sourcesPageSize a page,
// then names the machines reading them (readers.go):
// the intelligence groups, each with a button to turn it off (turning one
// on is done in the group's info panel), and the architecture sources being
// read (active or on trial), each with a button to drop it, and a button to
// add one (the owner's next message is read as the source).
const (
	sourcesPageSize = 10
	sourcesIntel    = "i"
	sourcesArch     = "a"
)

func (s *Service) sources(ctx context.Context, m msgCtx) error {
	v := kb.Viewer{UserID: m.owner}
	intelText, intelMarkup, err := s.intelSourcesPage(ctx, v, m.c, 0)
	if err != nil {
		return err
	}
	archText, archMarkup, err := s.archSourcesPage(ctx, v, m.c, 0)
	if err != nil {
		return err
	}
	readersText, readersMarkup, err := s.readersPage(ctx, v, m.c)
	if err != nil {
		return err
	}
	return s.reply(ctx, m, outMsg{intelText, intelMarkup}, outMsg{archText, archMarkup}, outMsg{readersText, readersMarkup})
}

// pageOf bounds page to the pages of n items and returns it with the range
// of its items and the number of pages.
func pageOf(n, page int) (int, int, int, int) {
	pages := max(1, (n+sourcesPageSize-1)/sourcesPageSize)
	page = min(max(page, 0), pages-1)
	from := page * sourcesPageSize
	return page, from, min(n, from+sourcesPageSize), pages
}

// pager is the row of previous and next buttons of a list of kind.
func (c copyText) pager(kind string, page, pages int) []wire.InlineButton {
	var row []wire.InlineButton
	if page > 0 {
		row = append(row, callbackButton(c.btnPrev, dataSourcesPage(kind, page-1)))
	}
	if page < pages-1 {
		row = append(row, callbackButton(c.btnNext, dataSourcesPage(kind, page+1)))
	}
	return row
}

// intelSourcesPage is one page of the intelligence groups.
func (s *Service) intelSourcesPage(ctx context.Context, v kb.Viewer, c copyText, page int) (string, *wire.ReplyMarkup, error) {
	list, err := s.cfg.KB.IntelSources(ctx, v)
	if err != nil {
		return "", nil, err
	}
	if len(list.Sources) == 0 {
		return c.intelSourcesNone, nil, nil
	}
	page, from, to, pages := pageOf(len(list.Sources), page)
	lines := []string{fmt.Sprintf(c.intelSourcesHeadF, len(list.Sources)), c.intelSourcesHint, ""}
	var buttons []wire.InlineButton
	for i, src := range list.Sources[from:to] {
		n := from + i + 1
		lines = append(lines, fmt.Sprintf("%d. %s", n, clean(src.Title, 120)))
		buttons = append(buttons, callbackButton(fmt.Sprintf("🔇 %d", n), dataIntelSourceOff(src.ChatID)))
	}
	if pages > 1 {
		lines = append(lines, "", fmt.Sprintf(c.pageF, page+1, pages))
	}
	return joinListLines(lines), keyboard(append(buttons, c.pager(sourcesIntel, page, pages)...)), nil
}

// archSourcesPage is one page of the architecture sources being read.
func (s *Service) archSourcesPage(ctx context.Context, v kb.Viewer, c copyText, page int) (string, *wire.ReplyMarkup, error) {
	list, err := s.cfg.KB.ArchSources(ctx, v)
	if err != nil {
		return "", nil, err
	}
	var reading []kb.ArchSource
	for _, src := range list.Sources {
		if src.State == kb.ArchActive || src.State == kb.ArchTrial {
			reading = append(reading, src)
		}
	}
	add := []wire.InlineButton{callbackButton(c.btnAddSource, data(verbAddSource, ""))}
	if len(reading) == 0 {
		return c.archSourcesNone, keyboard(add), nil
	}
	page, from, to, pages := pageOf(len(reading), page)
	lines := []string{fmt.Sprintf(c.archSourcesHeadF, len(reading)), ""}
	var buttons []wire.InlineButton
	for i, src := range reading[from:to] {
		n := from + i + 1
		state := c.stateActive
		if src.State == kb.ArchTrial {
			state = c.stateTrial
		}
		lines = append(lines, fmt.Sprintf("%d. %s · %s · %s", n, sourceName(src), src.Kind, state))
		buttons = append(buttons, callbackButton(fmt.Sprintf("🔇 %d", n), dataSourceOff(src.ID)))
	}
	if pages > 1 {
		lines = append(lines, "", fmt.Sprintf(c.pageF, page+1, pages))
	}
	buttons = append(append(buttons, c.pager(sourcesArch, page, pages)...), add...)
	return joinListLines(lines), keyboard(buttons), nil
}

// sourceName is a source's title, or its reference when it has none.
func sourceName(src kb.ArchSource) string {
	name := strings.TrimSpace(src.Title)
	if name == "" {
		name = src.Ref
	}
	return clean(name, 120)
}
