package chat

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"strings"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/media"
	"app.local/server/internal/ratelimit"
	"app.local/server/internal/stickers"
	"github.com/jackc/pgx/v5"
)

// stickerFileName names the file a still sticker is sent as: the apps draw a
// photo named sticker.* bare, without a bubble.
const stickerFileName = "sticker.webp"

// limitStickerPacks bounds the picker's reads (it asks again while a pack's
// pictures are being copied).
var limitStickerPacks = ratelimit.Rule{Rate: 1, Burst: 20}

// startBuiltinStickers stores the built-in packs in the background once the
// service starts, trying again with a growing pause until it works or the
// service stops; no request waits for it.
func (s *Service) startBuiltinStickers() {
	if !s.mediaEnabled() {
		return
	}
	s.background.Add(1)
	go func() {
		defer s.background.Done()
		wait := time.Second
		for {
			err := s.storeBuiltinStickers(s.stopCtx)
			if err == nil || s.stopCtx.Err() != nil {
				return
			}
			s.logger.Warn("storing the built-in sticker packs failed; tried again", "reason", err.Error(), "in", wait.String())
			select {
			case <-s.stopCtx.Done():
				return
			case <-time.After(wait):
			}
			wait = min(wait*2, 5*time.Minute)
		}
	}()
}

// storeBuiltinStickers stores each picture of the built-in packs as a
// server-owned photo (the same bytes once per tenant) and the packs and
// stickers as owner-0 rows every user's picker lists.
func (s *Service) storeBuiltinStickers(ctx context.Context) error {
	packs, err := stickers.Builtin()
	if err != nil {
		return err
	}
	for i, p := range packs {
		files := make([]int64, len(p.Stickers))
		for j, st := range p.Stickers {
			f, err := s.media.StoreServerImage(ctx, st.Picture)
			if err != nil {
				return fmt.Errorf("chat: store built-in sticker %s/%d: %w", p.SetName, st.Position, err)
			}
			files[j] = f.ID
		}
		if err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
			var packID int64
			if err := tx.QueryRow(ctx, `
				INSERT INTO sticker_packs (tenant_id, owner_id, account_id, set_name, title, position)
				VALUES ($1, 0, NULL, $2, $3, $4)
				ON CONFLICT (tenant_id, owner_id, account_id, set_name)
					DO UPDATE SET title = excluded.title, position = excluded.position
				RETURNING id`, s.cfg.TenantID, p.SetName, p.Title, i).Scan(&packID); err != nil {
				return fmt.Errorf("chat: store built-in pack: %w", err)
			}
			positions := make([]int32, len(p.Stickers))
			emojis := make([]string, len(p.Stickers))
			for j, st := range p.Stickers {
				positions[j], emojis[j] = int32(st.Position), st.Emoji
			}
			if _, err := tx.Exec(ctx, `DELETE FROM sticker_pack_items WHERE pack_id = $1 AND NOT (position = ANY($2))`,
				packID, positions); err != nil {
				return fmt.Errorf("chat: store built-in stickers: %w", err)
			}
			if _, err := tx.Exec(ctx, `
				INSERT INTO sticker_pack_items (pack_id, position, emoji, mime_type, file_id)
				SELECT $1, x.position, x.emoji, 'image/webp', x.file_id
				FROM unnest($2::int[], $3::text[], $4::bigint[]) AS x(position, emoji, file_id)
				ON CONFLICT (pack_id, position) DO UPDATE SET emoji = excluded.emoji, file_id = excluded.file_id`,
				packID, positions, emojis, files); err != nil {
				return fmt.Errorf("chat: store built-in stickers: %w", err)
			}
			return nil
		}); err != nil {
			return err
		}
	}
	return nil
}

// visiblePacks is the condition on sticker_packs sp for the packs viewer $2
// sees in tenant $1: the built-in ones and their own.
const visiblePacks = `sp.tenant_id = $1 AND sp.owner_id IN (0, $2)`

// pickerPack is a pack of me's picker before its stickers are read.
type pickerPack struct {
	id      int64
	pack    *appv1.StickerPack
	changed time.Time
	copied  int64
}

// ListStickerPacks lists the packs of me's picker: the built-in packs first,
// then the packs me's accounts read from other apps, in the order they keep
// there; a pack already listed (the same set through a second account) is not
// repeated. A pack of another app shows the stickers copied so far; open_set
// has the pictures of that pack of me copied next (the engine copies only
// packs opened in the last hour). The same version as the request's answers
// unchanged.
func (s *Service) ListStickerPacks(ctx context.Context, me int64, req *appv1.ListStickerPacksRequest) (*appv1.ListStickerPacksResponse, error) {
	if !s.mediaEnabled() {
		return nil, errMediaDisabled
	}
	if err := s.allow(ctx, limitStickerPacks, "sticker_packs", me); err != nil {
		return nil, err
	}
	if open := req.GetOpenSet(); stickers.ValidSetName(open) {
		if _, err := s.pool.Exec(ctx, `
			UPDATE sticker_packs sp SET wanted_at = now()
			WHERE sp.tenant_id = $1 AND sp.owner_id = $2 AND sp.set_name = $3
				AND EXISTS (SELECT 1 FROM sticker_pack_items si WHERE si.pack_id = sp.id AND si.file_id IS NULL AND NOT si.copy_failed)`,
			s.cfg.TenantID, me, open); err != nil {
			return nil, fmt.Errorf("chat: open sticker pack: %w", err)
		}
	}
	packs, version, err := s.pickerPacks(ctx, me)
	if err != nil {
		return nil, err
	}
	if v := req.GetVersion(); v != "" && v == version {
		return &appv1.ListStickerPacksResponse{Version: version, Unchanged: true}, nil
	}
	resp := &appv1.ListStickerPacksResponse{Version: version}
	byID := make(map[int64]*appv1.StickerPack, len(packs))
	ids := make([]int64, 0, len(packs))
	for _, p := range packs {
		resp.Packs = append(resp.Packs, p.pack)
		byID[p.id] = p.pack
		ids = append(ids, p.id)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT si.pack_id, si.position, si.document_id, si.emoji, `+media.FileColumns+`
		FROM sticker_pack_items si JOIN files f ON f.id = si.file_id
		WHERE si.pack_id = ANY($1)
		ORDER BY si.pack_id, si.position`, ids)
	if err != nil {
		return nil, fmt.Errorf("chat: list stickers: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var (
			packID, position int64
			docID, emoji     string
		)
		f, err := media.ScanFile(prefixedRow{row: rows, head: []any{&packID, &position, &docID, &emoji}})
		if err != nil {
			return nil, fmt.Errorf("chat: list stickers: %w", err)
		}
		ref := f.Ref()
		// The picker shows the original: no thumb or renditions to carry.
		ref.InlineThumb, ref.Sizes = nil, nil
		if p := byID[packID]; p != nil {
			p.Stickers = append(p.Stickers, &appv1.PackSticker{Position: int32(position), DocumentId: docID, Emoji: emoji, Media: ref})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("chat: list stickers: %w", err)
	}
	return resp, nil
}

// pickerPacks reads the packs of me's picker in order, without their stickers,
// and the version of what the picker shows.
func (s *Service) pickerPacks(ctx context.Context, me int64) ([]pickerPack, string, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT sp.id, sp.set_name, sp.title, sp.owner_id = 0, sp.updated_at,
			count(si.file_id), count(si.position) FILTER (WHERE si.file_id IS NULL AND NOT si.copy_failed)
		FROM sticker_packs sp LEFT JOIN sticker_pack_items si ON si.pack_id = sp.id
		WHERE `+visiblePacks+`
		GROUP BY sp.id
		ORDER BY sp.owner_id <> 0, sp.position, sp.id`, s.cfg.TenantID, me)
	if err != nil {
		return nil, "", fmt.Errorf("chat: list sticker packs: %w", err)
	}
	var (
		out     []pickerPack
		p       pickerPack
		name    string
		title   string
		builtIn bool
		pending int64
		seen    = map[string]bool{}
	)
	if _, err := pgx.ForEachRow(rows, []any{&p.id, &name, &title, &builtIn, &p.changed, &p.copied, &pending}, func() error {
		if seen[name] || (p.copied == 0 && pending == 0) {
			return nil
		}
		seen[name] = true
		p.pack = &appv1.StickerPack{SetName: name, Title: title, BuiltIn: builtIn, Pending: int32(pending)}
		out = append(out, p)
		return nil
	}); err != nil {
		return nil, "", fmt.Errorf("chat: list sticker packs: %w", err)
	}
	h := sha256.New()
	var b [8]byte
	for _, p := range out {
		for _, n := range []int64{p.id, p.changed.UnixNano(), p.copied, int64(p.pack.GetPending())} {
			binary.BigEndian.PutUint64(b[:], uint64(n))
			h.Write(b[:])
		}
	}
	return out, hex.EncodeToString(h.Sum(nil)[:12]), nil
}

// SendSticker posts a sticker of a pack me sees under the rules of SendMedia.
// The message carries the sticker's picture as a file of me (a built-in
// picture is copied for me once, deduplicated by its bytes) and the sticker
// itself, so a synced app that has the pack gets its own sticker.
func (s *Service) SendSticker(ctx context.Context, me int64, req *appv1.SendStickerRequest) (*appv1.SendStickerResponse, error) {
	if !s.mediaEnabled() {
		return nil, errMediaDisabled
	}
	set := strings.TrimSpace(req.GetSetName())
	if !stickers.ValidSetName(set) {
		return nil, errInvalid("set_name is not a sticker pack name")
	}
	if req.GetPosition() <= 0 {
		return nil, errInvalid("position must be positive")
	}
	if doc := req.GetDocumentId(); doc != "" && strings.Trim(doc, "0123456789") != "" {
		return nil, errInvalid("document_id is not a document id")
	}
	if req.GetRandomId() < 0 {
		return nil, errInvalid("random_id must not be negative")
	}
	if err := s.allow(ctx, limitSend, "send", me); err != nil {
		return nil, err
	}
	ref, file, err := s.stickerToSend(ctx, me, req.GetChatId(), set, req.GetPosition(), req.GetDocumentId())
	if err != nil {
		return nil, err
	}
	resp, err := s.postMedia(ctx, me, mediaPost{
		chatID: req.GetChatId(), topicID: req.GetTopicId(), replyTo: req.GetReplyToSeq(), randomID: req.GetRandomId(),
		quote:   req.GetReplyQuote(),
		sticker: ref,
		file:    func(t *txn) (*media.File, error) { return t.sendableFile(ctx, me, req.GetChatId(), file.PublicID) },
	})
	if err != nil {
		return nil, err
	}
	return &appv1.SendStickerResponse{Message: resp.GetMessage(), Ack: resp.GetAck()}, nil
}

// stickerToSend finds the sticker and the file of me that pictures it: a
// built-in sticker comes from the embedded pack (its picture copied for me
// once me is known to be in the chat), any other from me's own packs, where
// the document must still be at that position.
func (s *Service) stickerToSend(ctx context.Context, me, chatID int64, set string, position int32, documentID string) (*appv1.StickerRef, *media.File, error) {
	packs, err := stickers.Builtin()
	if err != nil {
		return nil, nil, err
	}
	for _, p := range packs {
		if p.SetName != set {
			continue
		}
		st, ok := p.Sticker(int(position))
		if !ok || documentID != "" {
			return nil, nil, errNotFound("sticker")
		}
		if _, _, err := s.activeChatFor(ctx, s.pool, chatID, me, false); err != nil {
			return nil, nil, err
		}
		f, err := s.media.OwnCopy(ctx, me, appv1.MediaKind_MEDIA_KIND_PHOTO, stickerFileName, st.Picture)
		if err != nil {
			return nil, nil, err
		}
		return &appv1.StickerRef{SetName: set, Position: position, Emoji: st.Emoji}, f, nil
	}
	row := s.pool.QueryRow(ctx, `
		SELECT si.document_id, si.emoji, `+media.FileColumns+`
		FROM sticker_packs sp
		JOIN sticker_pack_items si ON si.pack_id = sp.id AND si.position = $4
		JOIN files f ON f.id = si.file_id
		WHERE sp.tenant_id = $1 AND sp.owner_id = $2 AND sp.set_name = $3
		ORDER BY sp.id LIMIT 1`, s.cfg.TenantID, me, set, position)
	ref := &appv1.StickerRef{SetName: set, Position: position}
	f, err := media.ScanFile(prefixedRow{row: row, head: []any{&ref.DocumentId, &ref.Emoji}})
	if isNoRows(err) {
		return nil, nil, errNotFound("sticker")
	}
	if err != nil {
		return nil, nil, fmt.Errorf("chat: find sticker: %w", err)
	}
	if documentID != ref.GetDocumentId() {
		return nil, nil, errPrecondition("sticker_moved: the pack changed since the picker read it")
	}
	return ref, f, nil
}

// stickerFileAccess grants the pictures of the packs of the viewer's picker
// (sticker_set): a built-in pack, or one of the viewer's own accounts.
func (s *Service) stickerFileAccess(ctx context.Context, viewer int64, reqs []*appv1.GetFileUrlRequest, out []*media.Access) error {
	var ids, sets []string
	var index []int64
	for i, r := range reqs {
		if set := r.GetStickerSet(); set != "" && media.ValidPublicID(r.GetFileId()) {
			ids, sets, index = append(ids, r.GetFileId()), append(sets, set), append(index, int64(i))
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT DISTINCT ON (x.i) x.i, `+media.FileColumns+`
		FROM unnest($3::text[], $4::text[], $5::bigint[]) AS x(public_id, set_name, i)
		JOIN files f ON f.public_id = x.public_id AND f.tenant_id = $1
		JOIN sticker_pack_items si ON si.file_id = f.id
		JOIN sticker_packs sp ON sp.id = si.pack_id AND sp.set_name = x.set_name AND `+visiblePacks+`
		ORDER BY x.i`, s.cfg.TenantID, viewer, ids, sets, index)
	if err != nil {
		return fmt.Errorf("chat: authorize sticker files: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var i int64
		f, err := scanIndexedFile(rows, &i)
		if err != nil {
			return fmt.Errorf("chat: authorize sticker files: %w", err)
		}
		if i >= 0 && int(i) < len(out) {
			out[i] = &media.Access{File: f, ChatID: media.StickerChat}
		}
	}
	return rows.Err()
}
