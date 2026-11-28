package chat

import (
	"context"
	"fmt"
	"strings"
	"sync"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/media"
	"app.local/server/internal/stickers"
	"github.com/jackc/pgx/v5"
)

// stickerFileName names the file a still sticker is sent as: the apps draw a
// photo named sticker.* bare, without a bubble.
const stickerFileName = "sticker.webp"

// builtinStickerStore remembers that this process stored the built-in packs
// (their pictures as server files, their rows in sticker_packs); a failure is
// tried again at the next call.
type builtinStickerStore struct {
	mu   sync.Mutex
	done bool
}

// storeBuiltinStickers stores the built-in packs once per process: each
// picture as a server-owned photo (the same bytes once per tenant) and the
// packs and stickers as owner-0 rows every user's picker lists.
func (s *Service) storeBuiltinStickers(ctx context.Context) error {
	s.builtinStickers.mu.Lock()
	defer s.builtinStickers.mu.Unlock()
	if s.builtinStickers.done {
		return nil
	}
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
					DO UPDATE SET title = excluded.title, position = excluded.position, updated_at = now()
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
	s.builtinStickers.done = true
	return nil
}

// visiblePacks is the condition on sticker_packs sp for the packs viewer $2
// sees in tenant $1: the built-in ones and their own.
const visiblePacks = `sp.tenant_id = $1 AND sp.owner_id IN (0, $2)`

// ListStickerPacks lists the packs of me's picker: the built-in packs first,
// then the packs me's accounts read from other apps, in the order they keep
// there. A pack of another app shows the stickers copied so far, and a pack
// already listed (the same set through a second account) is not repeated.
func (s *Service) ListStickerPacks(ctx context.Context, me int64) (*appv1.ListStickerPacksResponse, error) {
	if !s.mediaEnabled() {
		return nil, errMediaDisabled
	}
	if err := s.storeBuiltinStickers(ctx); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `
		SELECT sp.id, sp.set_name, sp.title, sp.owner_id = 0, si.position, si.document_id, si.emoji, `+media.FileColumns+`
		FROM sticker_packs sp
		JOIN sticker_pack_items si ON si.pack_id = sp.id
		JOIN files f ON f.id = si.file_id
		WHERE `+visiblePacks+`
		ORDER BY sp.owner_id <> 0, sp.position, sp.id, si.position`, s.cfg.TenantID, me)
	if err != nil {
		return nil, fmt.Errorf("chat: list sticker packs: %w", err)
	}
	defer rows.Close()
	resp := &appv1.ListStickerPacksResponse{}
	var (
		current *appv1.StickerPack
		curID   int64
		skipID  int64
		seen    = map[string]bool{}
	)
	for rows.Next() {
		var (
			packID, position int64
			name, title      string
			builtIn          bool
			docID, emoji     string
		)
		f, err := media.ScanFile(prefixedRow{row: rows, head: []any{&packID, &name, &title, &builtIn, &position, &docID, &emoji}})
		if err != nil {
			return nil, fmt.Errorf("chat: list sticker packs: %w", err)
		}
		if packID == skipID {
			continue
		}
		if packID != curID {
			if seen[name] {
				skipID = packID
				continue
			}
			seen[name] = true
			current = &appv1.StickerPack{SetName: name, Title: title, BuiltIn: builtIn}
			curID = packID
			resp.Packs = append(resp.Packs, current)
		}
		current.Stickers = append(current.Stickers, &appv1.PackSticker{
			Position: int32(position), DocumentId: docID, Emoji: emoji, Media: f.Ref(),
		})
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("chat: list sticker packs: %w", err)
	}
	return resp, nil
}

// packSticker is a sticker of a pack me sees, with its stored picture.
type packSticker struct {
	ref     *appv1.StickerRef
	builtIn bool
	file    *media.File
}

// findPackSticker reads the sticker at position of the pack named set that
// me sees, a built-in pack first; nil when there is none or its picture is
// not copied yet.
func (s *Service) findPackSticker(ctx context.Context, me int64, set string, position int32) (*packSticker, error) {
	row := s.pool.QueryRow(ctx, `
		SELECT sp.owner_id = 0, si.document_id, si.emoji, `+media.FileColumns+`
		FROM sticker_packs sp
		JOIN sticker_pack_items si ON si.pack_id = sp.id AND si.position = $4
		JOIN files f ON f.id = si.file_id
		WHERE `+visiblePacks+` AND sp.set_name = $3
		ORDER BY sp.owner_id <> 0, sp.id LIMIT 1`, s.cfg.TenantID, me, set, position)
	p := &packSticker{ref: &appv1.StickerRef{SetName: set, Position: position}}
	f, err := media.ScanFile(prefixedRow{row: row, head: []any{&p.builtIn, &p.ref.DocumentId, &p.ref.Emoji}})
	if isNoRows(err) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("chat: find sticker: %w", err)
	}
	p.file = f
	return p, nil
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
	if req.GetRandomId() < 0 {
		return nil, errInvalid("random_id must not be negative")
	}
	if err := s.allow(ctx, limitSend, "send", me); err != nil {
		return nil, err
	}
	if err := s.storeBuiltinStickers(ctx); err != nil {
		return nil, err
	}
	st, err := s.findPackSticker(ctx, me, set, req.GetPosition())
	if err != nil {
		return nil, err
	}
	if st == nil {
		return nil, errNotFound("sticker")
	}
	file := st.file
	if st.builtIn {
		if file, err = s.ownBuiltinCopy(ctx, me, set, req.GetPosition()); err != nil {
			return nil, err
		}
	}
	resp, err := s.postMedia(ctx, me, mediaPost{
		chatID: req.GetChatId(), topicID: req.GetTopicId(), replyTo: req.GetReplyToSeq(), randomID: req.GetRandomId(),
		sticker: st.ref,
		file:    func(t *txn) (*media.File, error) { return t.sendableFile(ctx, me, req.GetChatId(), file.PublicID) },
	})
	if err != nil {
		return nil, err
	}
	return &appv1.SendStickerResponse{Message: resp.GetMessage(), Ack: resp.GetAck()}, nil
}

// ownBuiltinCopy returns me's file of the picture of a built-in sticker,
// storing it for me the first time.
func (s *Service) ownBuiltinCopy(ctx context.Context, me int64, set string, position int32) (*media.File, error) {
	packs, err := stickers.Builtin()
	if err != nil {
		return nil, err
	}
	for _, p := range packs {
		if p.SetName != set {
			continue
		}
		st, ok := p.Sticker(int(position))
		if !ok {
			break
		}
		return s.media.OwnCopy(ctx, me, appv1.MediaKind_MEDIA_KIND_PHOTO, stickerFileName, st.Picture)
	}
	return nil, errNotFound("sticker")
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
