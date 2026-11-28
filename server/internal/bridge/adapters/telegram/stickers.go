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

// sendSticker sends the set's own sticker that m pictures.
func (c *conn) sendSticker(ctx context.Context, api *tg.Client, peer tg.InputPeerClass, m bridge.OutMessage, reply tg.InputReplyToClass) (tg.UpdatesClass, error) {
	st := m.Sticker
	set, err := c.stickerSet(ctx, api, st.SetName)
	if err != nil {
		return nil, err
	}
	doc, ok := stickerDocument(set, st.DocumentID, st.Position)
	if !ok {
		return nil, fmt.Errorf("telegram: sticker %s/%d is not in the set", st.SetName, st.Position)
	}
	return api.MessagesSendMedia(ctx, &tg.MessagesSendMediaRequest{
		Peer: peer, Media: &tg.InputMediaDocument{ID: doc.AsInput()}, RandomID: m.RandomID, ReplyTo: reply})
}

// sendStickerOrPicture sends m, a message of one picture standing for a pack
// sticker: the set's own sticker, or the picture when the set, the sticker or
// the send fails. A wait Telegram asks for, or a revoked session, comes back
// as it is: the picture would meet the same answer.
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
	return sendPicture()
}

// stickerFallsBack reports whether a failed sticker send is retried as the
// picture.
func stickerFallsBack(ctx context.Context, err error) bool {
	if ctx.Err() != nil {
		return false
	}
	sorted := translateSend(err)
	var wait *bridge.RateLimitError
	return !errors.As(sorted, &wait) && !errors.Is(sorted, bridge.ErrSessionRevoked)
}

// ListStickerPacks implements bridge.StickerPackReader: the sticker sets the
// account installed (not archived, no masks or custom emoji), with their
// still and video stickers; animated Lottie stickers are left out.
func (a *Adapter) ListStickerPacks(ctx context.Context, acct bridge.Account, known map[string]int64) ([]bridge.StickerPack, error) {
	c, release, err := a.acquire(ctx, acct)
	if err != nil {
		return nil, err
	}
	defer release()
	return c.listStickerPacks(ctx, c.live.api(), known)
}

func (c *conn) listStickerPacks(ctx context.Context, api *tg.Client, known map[string]int64) ([]bridge.StickerPack, error) {
	res, err := api.MessagesGetAllStickers(ctx, 0)
	if err != nil {
		return nil, translate(err)
	}
	all, ok := res.(*tg.MessagesAllStickers)
	if !ok {
		return nil, fmt.Errorf("telegram: unexpected answer for the installed sticker sets: %T", res)
	}
	var packs []bridge.StickerPack
	for _, s := range all.Sets {
		if s.Archived || s.Masks || s.Emojis || s.ShortName == "" {
			continue
		}
		p := bridge.StickerPack{Name: s.ShortName, Title: s.Title, Hash: int64(s.Hash)}
		if h, ok := known[s.ShortName]; ok && h == p.Hash {
			p.Unchanged = true
			packs = append(packs, p)
			continue
		}
		set, err := api.MessagesGetStickerSet(ctx, &tg.MessagesGetStickerSetRequest{
			Stickerset: &tg.InputStickerSetID{ID: s.ID, AccessHash: s.AccessHash}})
		if err != nil {
			err = translate(err)
			if isWaitErr(err) || ctx.Err() != nil {
				return nil, err
			}
			if _, had := known[s.ShortName]; had {
				// Kept as it was rather than dropped for a refusal that may pass.
				p.Unchanged = true
				packs = append(packs, p)
			}
			continue
		}
		full, ok := set.(*tg.MessagesStickerSet)
		if !ok {
			continue
		}
		c.rememberStickerSet(s.ShortName, full)
		p.Stickers = packStickers(s.ShortName, full)
		packs = append(packs, p)
	}
	return packs, nil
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
