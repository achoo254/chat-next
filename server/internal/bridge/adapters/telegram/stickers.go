package telegram

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"app.local/server/internal/bridge"
	"github.com/gotd/td/tg"
)

var _ bridge.StickerPackReader = (*Adapter)(nil)

// stickerRef is the FetchMedia prefix of a sticker of a set:
// "sticker:<set short name>/<document id>".
const stickerRef = "sticker:"

// stickerSetTTL is how long a sticker set read from Telegram is used before it
// is read again: its documents carry file references that expire.
const stickerSetTTL = 30 * time.Minute

// tgsMime is Telegram's animated (Lottie) sticker, which Chat does not keep
// in a picker.
const tgsMime = "application/x-tgsticker"

type cachedStickerSet struct {
	set *tg.MessagesStickerSet
	at  time.Time
}

// stickerSet reads the set with this short name, from the cache while it is fresh.
func (c *conn) stickerSet(ctx context.Context, api *tg.Client, name string) (*tg.MessagesStickerSet, error) {
	c.mu.Lock()
	cached, ok := c.stickerSets[name]
	c.mu.Unlock()
	if ok && time.Since(cached.at) < stickerSetTTL {
		return cached.set, nil
	}
	res, err := api.MessagesGetStickerSet(ctx, &tg.MessagesGetStickerSetRequest{Stickerset: &tg.InputStickerSetShortName{ShortName: name}})
	if err != nil {
		return nil, translate(err)
	}
	set, ok := res.(*tg.MessagesStickerSet)
	if !ok {
		return nil, fmt.Errorf("telegram: unexpected answer for a sticker set: %T", res)
	}
	c.rememberStickerSet(name, set)
	return set, nil
}

func (c *conn) rememberStickerSet(name string, set *tg.MessagesStickerSet) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.stickerSets == nil {
		c.stickerSets = map[string]cachedStickerSet{}
	}
	c.stickerSets[name] = cachedStickerSet{set: set, at: time.Now()}
}

func (c *conn) forgetStickerSet(name string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.stickerSets, name)
}

// stickerDocument finds the sticker of set: by its document id when known,
// otherwise by its position (from 1) in the set's order.
func stickerDocument(set *tg.MessagesStickerSet, documentID string, position int) (*tg.Document, bool) {
	if documentID != "" {
		id, err := strconv.ParseInt(documentID, 10, 64)
		if err != nil {
			return nil, false
		}
		for _, d := range set.Documents {
			if doc, ok := d.(*tg.Document); ok && doc.ID == id {
				return doc, true
			}
		}
		return nil, false
	}
	if position <= 0 || position > len(set.Documents) {
		return nil, false
	}
	doc, ok := set.Documents[position-1].(*tg.Document)
	return doc, ok
}

func isWaitErr(err error) bool {
	var wait *bridge.RateLimitError
	return errors.As(err, &wait)
}

// packStickers lists the still and video stickers of a set at their positions.
func packStickers(name string, set *tg.MessagesStickerSet) []bridge.Sticker {
	emoji := map[int64]string{}
	for _, p := range set.Packs {
		for _, id := range p.Documents {
			if _, ok := emoji[id]; !ok {
				emoji[id] = p.Emoticon
			}
		}
	}
	var out []bridge.Sticker
	for i, d := range set.Documents {
		doc, ok := d.(*tg.Document)
		if !ok || doc.MimeType == tgsMime {
			continue
		}
		e := emoji[doc.ID]
		if e == "" {
			for _, attr := range doc.Attributes {
				if st, ok := attr.(*tg.DocumentAttributeSticker); ok {
					e = st.Alt
				}
			}
		}
		id := strconv.FormatInt(doc.ID, 10)
		out = append(out, bridge.Sticker{Position: i + 1, DocumentID: id, Emoji: e, MimeType: doc.MimeType, Size: doc.Size,
			Ref: stickerRef + name + "/" + id})
	}
	return out
}

// fetchSticker streams the bytes of a sticker of a set (ref after the prefix:
// "<set short name>/<document id>").
func (a *Adapter) fetchSticker(ctx context.Context, acct bridge.Account, rest string) (bridge.MediaStream, error) {
	name, docID, ok := strings.Cut(rest, "/")
	if !ok || name == "" || docID == "" {
		return nil, errors.New("telegram: bad sticker ref")
	}
	c, release, err := a.acquire(ctx, acct)
	if err != nil {
		return nil, err
	}
	set, err := c.stickerSet(ctx, c.live.api(), name)
	if err != nil {
		release()
		return nil, err
	}
	doc, ok := stickerDocument(set, docID, 0)
	if !ok {
		release()
		return nil, errors.New("telegram: the sticker is no longer in its set")
	}
	loc := &tg.InputDocumentFileLocation{ID: doc.ID, AccessHash: doc.AccessHash, FileReference: doc.FileReference}
	return c.download(loc, doc.MimeType, doc.Size, release), nil
}
