package telegram

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"app.local/server/internal/bridge"
	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"
)

// errStickerMismatch: the sticker found by position is not the one Chat shows
// (the set changed since Chat's copy was made).
var errStickerMismatch = errors.New("telegram: the set's sticker at that position has another emoji")

// sendSticker sends the set's own sticker that m pictures. A file reference
// Telegram no longer takes has the set read again and the send tried once more.
func (c *conn) sendSticker(ctx context.Context, api *tg.Client, peer tg.InputPeerClass, m bridge.OutMessage, reply tg.InputReplyToClass) (tg.UpdatesClass, error) {
	st := m.Sticker
	for attempt := 0; ; attempt++ {
		set, err := c.stickerSet(ctx, api, st.SetName)
		if err != nil {
			return nil, err
		}
		doc, err := pickSticker(set, st)
		if err != nil {
			return nil, err
		}
		u, err := api.MessagesSendMedia(ctx, &tg.MessagesSendMediaRequest{
			Peer: peer, Media: &tg.InputMediaDocument{ID: doc.AsInput()}, RandomID: m.RandomID, ReplyTo: reply})
		if attempt == 0 && tgerr.Is(err, "FILE_REFERENCE_EXPIRED", "FILE_REFERENCE_INVALID") {
			c.forgetStickerSet(st.SetName)
			continue
		}
		return u, err
	}
}

// pickSticker finds the sticker of set that st names: by document id when
// known; by position otherwise, and then only when its emoji is st's.
func pickSticker(set *tg.MessagesStickerSet, st *bridge.OutSticker) (*tg.Document, error) {
	doc, ok := stickerDocument(set, st.DocumentID, st.Position)
	if !ok {
		return nil, fmt.Errorf("telegram: sticker %s/%d is not in the set", st.SetName, st.Position)
	}
	if st.DocumentID == "" && st.Emoji != "" && plainEmoji(stickerAlt(doc)) != plainEmoji(st.Emoji) {
		return nil, errStickerMismatch
	}
	return doc, nil
}

// stickerAlt is the emoji Telegram gives a sticker document.
func stickerAlt(doc *tg.Document) string {
	for _, attr := range doc.Attributes {
		if st, ok := attr.(*tg.DocumentAttributeSticker); ok {
			return st.Alt
		}
	}
	return ""
}

// plainEmoji drops the variation selector U+FE0F, which one side may write and
// the other not.
func plainEmoji(s string) string { return strings.ReplaceAll(s, "️", "") }

// sendStickerOrPicture sends m, a message of one picture standing for a pack
// sticker: the set's own sticker, or the picture when the set or the sticker
// cannot be found or Telegram refuses the sticker. A wait Telegram asks for, a
// revoked session, or a send Telegram already took (RANDOM_ID_DUPLICATE) comes
// back as it is: the picture would meet the same answer, or go out twice.
func (c *conn) sendStickerOrPicture(ctx context.Context, api *tg.Client, peer tg.InputPeerClass, m bridge.OutMessage, reply tg.InputReplyToClass,
	sendPicture func() (tg.UpdatesClass, []int64, error)) (tg.UpdatesClass, []int64, error) {
	u, err := c.sendSticker(ctx, api, peer, m, reply)
	if err == nil {
		return u, []int64{m.RandomID}, nil
	}
	if !stickerFallsBack(ctx, err) {
		return nil, nil, err
	}
	c.forgetStickerSet(m.Sticker.SetName)
	c.logger().Info("a sticker goes to Telegram as its picture", "set", m.Sticker.SetName, "position", m.Sticker.Position, "reason", errorType(err))
	return sendPicture()
}

// stickerFallsBack reports whether a failed sticker send is retried as the picture.
func stickerFallsBack(ctx context.Context, err error) bool {
	if ctx.Err() != nil || tgerr.Is(err, "RANDOM_ID_DUPLICATE") {
		return false
	}
	sorted := translateSend(err)
	var wait *bridge.RateLimitError
	return !errors.As(sorted, &wait) && !errors.Is(sorted, bridge.ErrSessionRevoked)
}

// discardLog stands in for a logger the adapter was not given.
var discardLog = slog.New(slog.DiscardHandler)

func (c *conn) logger() *slog.Logger {
	if c.a == nil || c.a.cfg.Logger == nil {
		return discardLog
	}
	return c.a.cfg.Logger
}

// errorType is Telegram's error type, or the error itself for one of ours.
func errorType(err error) string {
	if rpc, ok := tgerr.As(err); ok {
		return rpc.Type
	}
	return err.Error()
}
