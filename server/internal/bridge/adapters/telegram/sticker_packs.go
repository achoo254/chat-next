package telegram

import (
	"context"
	"fmt"
	"time"

	"app.local/server/internal/bridge"
	"github.com/gotd/td/tg"
)

// stickerSetGap spaces the reads of the sticker sets of one listing.
var stickerSetGap = 300 * time.Millisecond

// ListStickerPacks implements bridge.StickerPackReader: the sticker sets the
// account installed (not archived, no masks or custom emoji), at most max,
// with their still and video stickers; animated Lottie stickers are left out.
func (a *Adapter) ListStickerPacks(ctx context.Context, acct bridge.Account, known map[string]int64, max int) ([]bridge.StickerPack, error) {
	c, release, err := a.acquire(ctx, acct)
	if err != nil {
		return nil, err
	}
	defer release()
	return c.listStickerPacks(ctx, c.live.api(), known, max)
}

func (c *conn) listStickerPacks(ctx context.Context, api *tg.Client, known map[string]int64, max int) ([]bridge.StickerPack, error) {
	res, err := api.MessagesGetAllStickers(ctx, 0)
	if err != nil {
		return nil, translate(err)
	}
	all, ok := res.(*tg.MessagesAllStickers)
	if !ok {
		return nil, fmt.Errorf("telegram: unexpected answer for the installed sticker sets: %T", res)
	}
	var usable []tg.StickerSet
	for _, s := range all.Sets {
		if len(usable) == max {
			break
		}
		if !s.Archived && !s.Masks && !s.Emojis && s.ShortName != "" {
			usable = append(usable, s)
		}
	}
	packs := make([]bridge.StickerPack, 0, len(usable))
	read := 0
	for i, s := range usable {
		p := bridge.StickerPack{Name: s.ShortName, Title: s.Title, Hash: int64(s.Hash)}
		if h, ok := known[s.ShortName]; ok && h == p.Hash {
			p.Unchanged = true
			packs = append(packs, p)
			continue
		}
		if read > 0 {
			if err := sleepCtx(ctx, stickerSetGap); err != nil {
				return withUnread(packs, usable[i:], known), err
			}
		}
		read++
		set, err := api.MessagesGetStickerSet(ctx, &tg.MessagesGetStickerSetRequest{
			Stickerset: &tg.InputStickerSetID{ID: s.ID, AccessHash: s.AccessHash}})
		if err != nil {
			err = translate(err)
			if isWaitErr(err) || ctx.Err() != nil {
				return withUnread(packs, usable[i:], known), err
			}
			if _, had := known[s.ShortName]; had {
				// Kept as it was rather than dropped for a refusal that may pass.
				p.Unchanged, p.Hash = true, known[s.ShortName]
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

// withUnread adds the sets not read yet to packs: a known one as Unchanged (it
// keeps what is stored, and its old hash has it read again next time), an
// unknown one left out.
func withUnread(packs []bridge.StickerPack, unread []tg.StickerSet, known map[string]int64) []bridge.StickerPack {
	for _, s := range unread {
		if h, ok := known[s.ShortName]; ok {
			packs = append(packs, bridge.StickerPack{Name: s.ShortName, Title: s.Title, Hash: h, Unchanged: true})
		}
	}
	return packs
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}
