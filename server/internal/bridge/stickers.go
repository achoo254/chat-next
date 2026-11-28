package bridge

import "context"

// OutSticker names the pack sticker an OutMessage pictures (Chat's
// Message.sticker). The adapter sends the app's own sticker when it finds it,
// and the picture in OutMessage.Media when it cannot.
type OutSticker struct {
	// SetName is the short name of the pack in the app.
	SetName string
	// DocumentID is the sticker in the app; empty when only Position is known.
	DocumentID string
	// Position is the place of the sticker in the pack, from 1.
	Position int
	// Emoji is the sticker's emoji in Chat: found by Position alone, the app's
	// sticker must have the same one, or the picture is sent.
	Emoji string
}

// StickerPack is a sticker pack the account installed in the other app.
type StickerPack struct {
	// Name is the pack's short name; Title what the app shows.
	Name  string
	Title string
	// Hash is the app's version of the pack; it changes when the pack does.
	Hash int64
	// Unchanged: the pack still has the Hash the engine gave as known, and
	// Stickers is left empty.
	Unchanged bool
	// Stickers in the pack's order; the ones Chat cannot show are left out,
	// keeping the position of the others.
	Stickers []Sticker
}

// Sticker is one sticker of a StickerPack.
type Sticker struct {
	// Position is the place of the sticker in its pack, from 1.
	Position int
	// DocumentID is the sticker in the app.
	DocumentID string
	Emoji      string
	MimeType   string
	Size       int64
	// Ref is the FetchMedia ref of the sticker's bytes.
	Ref string
}

// StickerPackReader is implemented by an adapter that can list the sticker
// packs the account installed in the other app.
type StickerPackReader interface {
	// ListStickerPacks returns the account's packs in the order the app keeps
	// them, at most max. known holds the Hash of each pack the engine already
	// has, by name: a pack still at that hash comes back Unchanged, without its
	// stickers. When the app asks to wait (*RateLimitError) or fails part way,
	// the packs read so far come back with the error, every known pack not read
	// yet as Unchanged and the other unread ones left out, so storing them and
	// asking again later converges.
	ListStickerPacks(ctx context.Context, acct Account, known map[string]int64, max int) ([]StickerPack, error)
}
