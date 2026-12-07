package intelbot

import (
	"context"
	"errors"
	"fmt"

	"app.local/server/internal/botapi/wire"
	"app.local/server/internal/kb"
)

// NotifyIntelHot sends each hot item of ids to owner as its own message,
// with a read button (kb.IntelNotifier). The chat is opened for the owner
// when they never had one. An item gone or unreadable is skipped; an owner
// who deleted the chat or blocked the bot gets nothing, which is not an
// error. Each send carries a random_id from the item and its latest
// mention, so a retry sends nothing new.
func (s *Service) NotifyIntelHot(ctx context.Context, owner int64, ids []int64) error {
	c, err := s.copyFor(ctx, owner)
	if err != nil {
		return err
	}
	v := kb.Viewer{UserID: owner}
	ai, err := s.hasReader(ctx, v, false)
	if err != nil {
		return err
	}
	var msgs []outMsg
	var causes [][]any
	for _, id := range ids {
		it, err := s.cfg.KB.GetIntel(ctx, v, id)
		if errors.Is(err, kb.ErrNotFound) {
			continue
		}
		if err != nil {
			return err
		}
		if it.Unreadable {
			continue
		}
		text, markup := c.hotMessage(it, ai)
		msgs = append(msgs, outMsg{text, markup})
		causes = append(causes, []any{"hot", owner, it.ID, it.LastSeenAt.UnixNano()})
	}
	if len(msgs) == 0 {
		return nil
	}
	chatID, err := s.ownerChat(ctx, owner)
	if err != nil || chatID == 0 {
		return err
	}
	for i, m := range msgs {
		sent, err := s.send(ctx, chatID, randomID(causes[i]...), m.text, m.markup)
		if err != nil || !sent {
			return err
		}
	}
	return nil
}

// NotifyArchSourceAdded tells owner that the Advisor added src, with its
// reason (machine-written, plain and cut) and a button to drop it
// (kb.ArchNotifier).
func (s *Service) NotifyArchSourceAdded(ctx context.Context, owner int64, src kb.ArchSource) error {
	c, err := s.copyFor(ctx, owner)
	if err != nil {
		return err
	}
	var reason string
	if src.DecisionReason != "" {
		reason = fmt.Sprintf(c.reasonF, clean(src.DecisionReason, reasonMax))
	}
	text := paragraphs(fmt.Sprintf(c.sourceAddedF, sourceName(src)), reason)
	markup := keyboard([]wire.InlineButton{callbackButton(c.btnDrop, dataSourceOff(src.ID))})
	return s.sendToOwner(ctx, owner, []outMsg{{text, markup}}, "source", owner, src.ID)
}
