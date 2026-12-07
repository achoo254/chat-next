package intelbot

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"time"

	"app.local/server/internal/botapi/wire"
	"app.local/server/internal/chat"
	"app.local/server/internal/kb"
	"github.com/jackc/pgx/v5"
)

// The daily digests. Every minute, for each owner of news, from the
// owner's hour (Asia/Saigon) the day's digests go out once: the unread
// security items of the digest and hot bands last mentioned in the 24 hours
// before, the owner's top architecture items of those 24 hours, and on
// Mondays the link to the weekly architecture digest. intel_bot_digests
// keeps the last day of each, written after a successful send (or when there
// was nothing to send), so a restart never sends a day twice; a process
// that was down at the hour sends the latest missed day once when it starts
// (never a backlog). Sends carry a random_id from the owner, kind, day and
// index, so a crash between the send and the mark sends nothing new.
const (
	digestEvery = time.Minute
	dayWindow   = 24 * time.Hour
	weekWindow  = 7 * 24 * time.Hour
	// listMax is the most items of a security list or the weekly lists.
	listMax = 10
	// weekLinkFresh: a weekly digest older than this is not linked again.
	weekLinkFresh = 7 * 24 * time.Hour
)

// Kinds of intel_bot_digests.
const (
	kindIntel    = "intel"
	kindArch     = "arch"
	kindArchWeek = "arch_week"
)

// outMsg is one message to send.
type outMsg struct {
	text   string
	markup *wire.ReplyMarkup
}

// RunDigests sends the daily digests until ctx ends.
func (s *Service) RunDigests(ctx context.Context) {
	ticker := time.NewTicker(digestEvery)
	defer ticker.Stop()
	for {
		if err := s.DigestsOnce(ctx); err != nil && ctx.Err() == nil {
			s.cfg.Logger.Warn("intel bot digests failed", "err", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// DigestsOnce sends every owner's digests that are due and not sent yet.
// An owner who fails does not hold the others back; the first error is
// returned.
func (s *Service) DigestsOnce(ctx context.Context) error {
	owners, err := s.cfg.KB.NewsOwners(ctx)
	if err != nil {
		return err
	}
	var first error
	for _, owner := range owners {
		err := s.digestOwner(ctx, owner)
		if errors.Is(err, kb.ErrClosed) || errors.Is(err, kb.ErrForbidden) {
			continue // Knowledge closed or the account going: try again later.
		}
		if err != nil {
			s.cfg.Logger.Warn("intel bot digest of an owner failed", "user_id", owner, "err", err)
			first = cmp.Or(first, err)
		}
	}
	return first
}

// dueDay is the day (Asia/Saigon, as a date column holds it) whose digests
// are due at now: today from hour on, yesterday before.
func dueDay(now time.Time, hour int) time.Time {
	day := chat.SaigonDay(now)
	if now.In(chat.Saigon).Hour() < hour {
		day = day.AddDate(0, 0, -1)
	}
	return day
}

// digestOwner sends the owner's due digests.
func (s *Service) digestOwner(ctx context.Context, owner int64) error {
	st, err := s.loadSettings(ctx, owner)
	if err != nil {
		return err
	}
	now := s.cfg.Now()
	day := dueDay(now, st.hour)
	marks, err := s.loadMarks(ctx, owner)
	if err != nil {
		return err
	}
	due := func(kind string) bool { last, ok := marks[kind]; return !ok || last.Before(day) }
	weekly := day.Weekday() == time.Monday && due(kindArchWeek)
	if !due(kindIntel) && !due(kindArch) && !weekly {
		return nil
	}
	c, err := s.copyFor(ctx, owner)
	if err != nil {
		return err
	}
	v := kb.Viewer{UserID: owner}
	key := day.Format(time.DateOnly)
	steps := []struct {
		kind string
		run  bool
		msgs func() ([]outMsg, error)
	}{
		{kindIntel, due(kindIntel), func() ([]outMsg, error) {
			return s.intelMessages(ctx, v, c, now.Add(-dayWindow), true, c.intelDayHeadF, st.intelDigest)
		}},
		{kindArch, due(kindArch), func() ([]outMsg, error) {
			return s.archDayMessages(ctx, v, c, now.Add(-dayWindow), st.archTop, st.archDigest)
		}},
		{kindArchWeek, weekly, func() ([]outMsg, error) { return s.weekLinkMessages(ctx, v, c, now, st.archDigest) }},
	}
	for _, step := range steps {
		if !step.run {
			continue
		}
		msgs, err := step.msgs()
		if err != nil {
			return err
		}
		if err := s.sendToOwner(ctx, owner, msgs, owner, step.kind, key); err != nil {
			return err
		}
		if err := s.mark(ctx, owner, step.kind, day); err != nil {
			return err
		}
	}
	return nil
}

// sendToOwner sends msgs in the owner's chat (created when needed), each
// with a random_id from cause and its index. Nothing to send, a chat the
// owner deleted or a bot they blocked is not an error.
func (s *Service) sendToOwner(ctx context.Context, owner int64, msgs []outMsg, cause ...any) error {
	if len(msgs) == 0 {
		return nil
	}
	chatID, err := s.ownerChat(ctx, owner)
	if err != nil || chatID == 0 {
		return err
	}
	return s.sendAll(ctx, chatID, msgs, cause...)
}

// sendAll sends msgs in chatID, stopping when the user blocked the bot.
func (s *Service) sendAll(ctx context.Context, chatID int64, msgs []outMsg, cause ...any) error {
	for i, m := range msgs {
		sent, err := s.send(ctx, chatID, randomID(append(cause, i)...), m.text, m.markup)
		if err != nil || !sent {
			return err
		}
	}
	return nil
}

func (s *Service) loadMarks(ctx context.Context, owner int64) (map[string]time.Time, error) {
	rows, err := s.cfg.Pool.Query(ctx, `SELECT kind, last_day FROM intel_bot_digests WHERE user_id = $1`, owner)
	if err != nil {
		return nil, fmt.Errorf("intelbot: digest marks: %w", err)
	}
	marks := map[string]time.Time{}
	var kind string
	var day time.Time
	if _, err := pgx.ForEachRow(rows, []any{&kind, &day}, func() error {
		marks[kind] = day
		return nil
	}); err != nil {
		return nil, fmt.Errorf("intelbot: digest marks: %w", err)
	}
	return marks, nil
}

// mark records day as the last day of the owner's digest kind.
func (s *Service) mark(ctx context.Context, owner int64, kind string, day time.Time) error {
	if _, err := s.cfg.Pool.Exec(ctx, `
		INSERT INTO intel_bot_digests (user_id, kind, last_day) VALUES ($1, $2, $3)
		ON CONFLICT (user_id, kind) DO UPDATE SET last_day = greatest(intel_bot_digests.last_day, excluded.last_day)`,
		owner, kind, day); err != nil {
		return fmt.Errorf("intelbot: mark digest: %w", err)
	}
	return nil
}

// pickIntel chooses the items of a security list: the digest and hot bands,
// last mentioned since since, unread ones only when unreadOnly, readable,
// the highest score first (the latest mention breaks ties), at most limit.
func pickIntel(items []kb.IntelItem, since time.Time, unreadOnly bool, limit int) []kb.IntelItem {
	var out []kb.IntelItem
	for _, it := range items {
		if it.Band == kb.IntelLow || it.Unreadable || it.LastSeenAt.Before(since) || (unreadOnly && it.ReadAt != nil) {
			continue
		}
		out = append(out, it)
	}
	slices.SortStableFunc(out, func(a, b kb.IntelItem) int {
		return cmp.Or(cmp.Compare(b.Score, a.Score), b.LastSeenAt.Compare(a.LastSeenAt), cmp.Compare(b.ID, a.ID))
	})
	return out[:min(len(out), limit)]
}

// pickArch chooses the items of an architecture list: kept or mentioned
// again since since (LastSeenAt is when the source posted it, often long
// before the reader found it, so CreatedAt counts too), unread ones only
// when unreadOnly, readable, the highest score first (the newest breaks
// ties), at most limit.
func pickArch(items []kb.ArchItem, since time.Time, unreadOnly bool, limit int) []kb.ArchItem {
	var out []kb.ArchItem
	for _, it := range items {
		recent := !it.LastSeenAt.Before(since) || !it.CreatedAt.Before(since)
		if it.Unreadable || !recent || (unreadOnly && it.ReadAt != nil) {
			continue
		}
		out = append(out, it)
	}
	slices.SortStableFunc(out, func(a, b kb.ArchItem) int {
		return cmp.Or(cmp.Compare(b.Score, a.Score), cmp.Compare(b.ID, a.ID))
	})
	return out[:min(len(out), limit)]
}

// intelMessages is the security list of the items since since (one
// message), none when on is false or no item qualifies.
func (s *Service) intelMessages(ctx context.Context, v kb.Viewer, c copyText, since time.Time, unreadOnly bool, headF string, on bool) ([]outMsg, error) {
	if !on {
		return nil, nil
	}
	all, err := s.cfg.KB.ListIntel(ctx, v, kb.IntelFilter{Since: &since, UnreadOnly: unreadOnly})
	if err != nil {
		return nil, err
	}
	items := pickIntel(all, since, unreadOnly, listMax)
	if len(items) == 0 {
		return nil, nil
	}
	readAll := func(ids []int64) string { return s.dataReadList(v.UserID, ids) }
	text, markup := c.intelListMessage(fmt.Sprintf(headF, len(items)), items, readAll)
	return []outMsg{{text, markup}}, nil
}

// archItems lists v's architecture items, the newest first (one page).
func (s *Service) archItems(ctx context.Context, v kb.Viewer, unreadOnly bool) ([]kb.ArchItem, error) {
	return s.cfg.KB.ListArchItems(ctx, v, kb.ArchItemFilter{UnreadOnly: unreadOnly, Limit: kb.ArchItemsPageMax})
}

// archDayMessages is the daily architecture top: a heading, then one
// message per item (each with its own buttons); none when on is false or
// no item qualifies.
func (s *Service) archDayMessages(ctx context.Context, v kb.Viewer, c copyText, since time.Time, top int, on bool) ([]outMsg, error) {
	if !on {
		return nil, nil
	}
	all, err := s.archItems(ctx, v, true)
	if err != nil {
		return nil, err
	}
	items := pickArch(all, since, true, top)
	if len(items) == 0 {
		return nil, nil
	}
	ai, err := s.hasReader(ctx, v, true)
	if err != nil {
		return nil, err
	}
	msgs := []outMsg{{text: fmt.Sprintf(c.archDayHeadF, len(items))}}
	for _, it := range items {
		text, markup := c.archMessage(it, ai)
		msgs = append(msgs, outMsg{text, markup})
	}
	return msgs, nil
}

// archWeekMessages is the week's architecture top as one numbered list
// with a read button per unread item.
func (s *Service) archWeekMessages(ctx context.Context, v kb.Viewer, c copyText, since time.Time) ([]outMsg, error) {
	all, err := s.archItems(ctx, v, false)
	if err != nil {
		return nil, err
	}
	items := pickArch(all, since, false, listMax)
	if len(items) == 0 {
		return nil, nil
	}
	lines := []string{fmt.Sprintf(c.archWeekHeadF, len(items))}
	var buttons []wire.InlineButton
	for i, it := range items {
		mark := ""
		if it.ReadAt != nil {
			mark = "✓ "
		} else {
			buttons = append(buttons, callbackButton(fmt.Sprintf("✓ %d", i+1), dataArchRead(it.ID)))
		}
		lines = append(lines, "", fmt.Sprintf("%d. %s%s", i+1, mark, c.archLine(it)))
	}
	return []outMsg{{joinListLines(lines), keyboard(buttons)}}, nil
}

// weekLinkMessages links the latest weekly architecture digest in
// Knowledge, when one was written in the last week.
func (s *Service) weekLinkMessages(ctx context.Context, v kb.Viewer, c copyText, now time.Time, on bool) ([]outMsg, error) {
	if !on {
		return nil, nil
	}
	notes, err := s.cfg.KB.ArchNotes(ctx, v)
	if err != nil {
		return nil, err
	}
	d := notes.Digest
	if d == nil || d.DocumentID == "" || now.Sub(d.UpdatedAt) > weekLinkFresh {
		return nil, nil
	}
	text := fmt.Sprintf(c.weekLinkF, clean(d.Week, 20), clean(d.Title, 200))
	link := s.cfg.Origin + "/kb/d/" + url.PathEscape(d.DocumentID)
	return []outMsg{{text, keyboard([]wire.InlineButton{urlButton(c.btnOpenWeek, link)})}}, nil
}
