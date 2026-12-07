package intelbot

import (
	"context"
	"fmt"
	"strconv"
	"strings"

	"app.local/server/internal/botapi/wire"
	"app.local/server/internal/kb"
)

// The third message of /nguon names the machine reading each kind of news
// and offers every machine of the owner for each, the chosen one ticked.
// A press sets that reader and shows the message again in place.
const (
	readerIntel = "i"
	readerArch  = "a"
	// readerNameMax bounds a machine's name on a button.
	readerNameMax = 14
)

func dataReader(kind string, machineID int64) string {
	return data(verbReader, kind+":"+strconv.FormatInt(machineID, 10))
}

// readersPage is the message of the readers and its buttons.
func (s *Service) readersPage(ctx context.Context, v kb.Viewer, c copyText) (string, *wire.ReplyMarkup, error) {
	intel, err := s.cfg.KB.IntelSources(ctx, v)
	if err != nil {
		return "", nil, err
	}
	arch, err := s.cfg.KB.ArchSources(ctx, v)
	if err != nil {
		return "", nil, err
	}
	machines, err := s.cfg.KB.OwnMachines(ctx, v)
	if err != nil {
		return "", nil, err
	}
	name := func(r *kb.IntelReaderMachine) string {
		if r == nil || r.Gone {
			return c.readerNone
		}
		return clean(r.Name, 60)
	}
	lines := []string{c.readersHead, fmt.Sprintf(c.readerIntelF, name(intel.Reader)), fmt.Sprintf(c.readerArchF, name(arch.Reader))}
	if len(machines) == 0 {
		return strings.Join(append(lines, "", c.readersNoMachine), "\n"), nil, nil
	}
	lines = append(lines, "", c.readersHint)
	chosen := func(r *kb.IntelReaderMachine, id int64) string {
		if r != nil && !r.Gone && r.MachineID == id {
			return "✓ "
		}
		return ""
	}
	var intelRow, archRow []wire.InlineButton
	for _, m := range machines {
		label := clean(m.Name, readerNameMax)
		intelRow = append(intelRow, callbackButton(chosen(intel.Reader, m.ID)+"📡 "+label, dataReader(readerIntel, m.ID)))
		archRow = append(archRow, callbackButton(chosen(arch.Reader, m.ID)+"🏗 "+label, dataReader(readerArch, m.ID)))
	}
	return strings.Join(lines, "\n"), keyboard(intelRow, archRow), nil
}

// pressReader makes the machine of the press read that kind of news.
func (s *Service) pressReader(ctx context.Context, p press, arg string) (string, error) {
	kind, rawID, _ := strings.Cut(arg, ":")
	id, ok := parseID(rawID)
	if !ok {
		return p.c.answerNotFound, nil
	}
	var err error
	switch kind {
	case readerIntel:
		_, err = s.cfg.KB.SetIntelReader(ctx, p.viewer, id, "")
	case readerArch:
		_, err = s.cfg.KB.SetArchReader(ctx, p.viewer, id, "")
	default:
		return "", nil
	}
	if err != nil {
		return notFound(err, p.c.answerNotFound)
	}
	text, markup, err := s.readersPage(ctx, p.viewer, p.c)
	if err != nil {
		return "", err
	}
	m := p.cb.Message
	return "", s.edit(ctx, m.Chat.ID, m.Seq, text, markup)
}
