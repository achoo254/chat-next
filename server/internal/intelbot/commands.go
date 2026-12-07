package intelbot

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"app.local/server/internal/botapi/wire"
	"app.local/server/internal/chat"
	"app.local/server/internal/kb"
)

// msgCtx is one message of an owner being answered.
type msgCtx struct {
	updateID int64
	chatID   int64
	owner    int64
	c        copyText
}

// reply sends msgs in the message's chat, once per update.
func (s *Service) reply(ctx context.Context, m msgCtx, msgs ...outMsg) error {
	return s.sendAll(ctx, m.chatID, msgs, "update", m.updateID)
}

// line is a message of text alone.
func line(text string) outMsg { return outMsg{text: text} }

func (s *Service) onMessage(ctx context.Context, updateID int64, wm *wire.Message) error {
	user := wm.From.ID
	c, err := s.copyFor(ctx, user)
	if err != nil {
		return err
	}
	m := msgCtx{updateID: updateID, chatID: wm.Chat.ID, owner: user, c: c}
	ok, answer, err := s.access(ctx, user, c)
	if err != nil {
		return err
	}
	if !ok {
		return s.reply(ctx, m, line(answer))
	}
	text := strings.TrimSpace(wm.Text)
	name, _, isCommand := chat.CommandOf(text)
	if !isCommand {
		if text != "" && s.isPending(user) {
			return s.addSource(ctx, m, text)
		}
		return s.reply(ctx, m, line(c.help))
	}
	s.setPending(user, false)
	args := strings.TrimSpace(strings.TrimPrefix(text, strings.Fields(text)[0]))
	switch strings.ToLower(name) {
	case cmdStart:
		return s.reply(ctx, m, line(c.welcome+"\n\n"+c.help))
	case cmdToday:
		return s.today(ctx, m)
	case cmdWeek:
		return s.week(ctx, m)
	case cmdSearch:
		if args == "" {
			return s.reply(ctx, m, line(c.searchUsage))
		}
		return s.sendSearch(ctx, user, m.chatID, randomID("update", updateID), c, args, 0)
	case cmdSources:
		return s.sources(ctx, m)
	case cmdSettings:
		st, err := s.loadSettings(ctx, user)
		if err != nil {
			return err
		}
		text, markup := c.settingsMessage(st)
		return s.reply(ctx, m, outMsg{text, markup})
	default:
		return s.reply(ctx, m, line(c.help))
	}
}

// today sends the security list and the architecture top of the last 24
// hours now, without touching the daily marks.
func (s *Service) today(ctx context.Context, m msgCtx) error {
	v := kb.Viewer{UserID: m.owner}
	st, err := s.loadSettings(ctx, m.owner)
	if err != nil {
		return err
	}
	since := s.cfg.Now().Add(-dayWindow)
	intel, err := s.intelMessages(ctx, v, m.c, since, true, m.c.intelDayHeadF, true)
	if err != nil {
		return err
	}
	arch, err := s.archDayMessages(ctx, v, m.c, since, st.archTop, true)
	if err != nil {
		return err
	}
	msgs := append(intel, arch...)
	if len(msgs) == 0 {
		msgs = []outMsg{line(m.c.nothingDay)}
	}
	return s.reply(ctx, m, msgs...)
}

// week sends the top security and architecture items of the last 7 days,
// read or not, and the link to the weekly digest when there is one.
func (s *Service) week(ctx context.Context, m msgCtx) error {
	v := kb.Viewer{UserID: m.owner}
	now := s.cfg.Now()
	since := now.Add(-weekWindow)
	intel, err := s.intelMessages(ctx, v, m.c, since, false, m.c.intelWeekHeadF, true)
	if err != nil {
		return err
	}
	arch, err := s.archWeekMessages(ctx, v, m.c, since)
	if err != nil {
		return err
	}
	link, err := s.weekLinkMessages(ctx, v, m.c, now, true)
	if err != nil {
		return err
	}
	msgs := append(append(intel, arch...), link...)
	if len(msgs) == 0 {
		msgs = []outMsg{line(m.c.nothingWeek)}
	}
	return s.reply(ctx, m, msgs...)
}

// addSource reads text as an architecture source to add (the forms of
// kb.ArchSourceInput) and adds it as the owner's own decision.
func (s *Service) addSource(ctx context.Context, m msgCtx, text string) error {
	in, ok := parseSource(text)
	if !ok {
		return s.reply(ctx, m, line(m.c.addSourceBad+"\n\n"+m.c.addSourceAsk))
	}
	_, err := s.cfg.KB.AddArchSource(ctx, kb.Viewer{UserID: m.owner}, in, fmt.Sprintf("intelbot:%d", m.updateID))
	if errors.Is(err, kb.ErrInvalid) {
		return s.reply(ctx, m, line(m.c.addSourceBad+"\n\n"+m.c.addSourceAsk))
	}
	if err != nil {
		return err
	}
	s.setPending(m.owner, false)
	name := in.Title
	if name == "" {
		name = in.Ref
	}
	return s.reply(ctx, m, line(fmt.Sprintf(m.c.addSourceDoneF, clean(name, 120))))
}

// sourceKinds are the kinds of an architecture source, as written first.
var sourceKinds = []string{kb.ArchKindTelegram, kb.ArchKindRSS, kb.ArchKindHNQuery, kb.ArchKindGitHubRepo,
	kb.ArchKindBlueskyActor, kb.ArchKindRedditSub}

// parseSource reads "<kind> <ref> [| title]", or the short forms "@channel"
// and "https://…" (an RSS feed). kb checks the reference itself.
func parseSource(text string) (kb.ArchSourceInput, bool) {
	ref, title, _ := strings.Cut(text, "|")
	ref, title = strings.TrimSpace(ref), strings.TrimSpace(title)
	fields := strings.Fields(ref)
	if len(fields) == 0 {
		return kb.ArchSourceInput{}, false
	}
	kind := strings.ToLower(fields[0])
	for _, k := range sourceKinds {
		if kind == k && len(fields) > 1 {
			return kb.ArchSourceInput{Kind: k, Ref: strings.Join(fields[1:], " "), Title: title}, true
		}
	}
	if len(fields) != 1 {
		return kb.ArchSourceInput{}, false
	}
	switch {
	case strings.HasPrefix(ref, "@"):
		return kb.ArchSourceInput{Kind: kb.ArchKindTelegram, Ref: ref, Title: title}, true
	case strings.HasPrefix(ref, "https://") || strings.HasPrefix(ref, "http://"):
		return kb.ArchSourceInput{Kind: kb.ArchKindRSS, Ref: ref, Title: title}, true
	}
	return kb.ArchSourceInput{}, false
}
