package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"app.local/server/internal/bridge"
	"app.local/server/internal/stickers"
	"github.com/jackc/pgx/v5"
)

// The sticker packs the account installed in the other app are read into
// sticker_packs (owner: the account's owner, who alone sees them in the
// picker), and their pictures are copied into Chat a few at a time.
const (
	// stickerPacksEvery is how often the packs are read again; a pack that did
	// not change costs no further call.
	stickerPacksEvery = 6 * time.Hour
	// stickerPacksRetry is when a read that failed is tried again.
	stickerPacksRetry = 30 * time.Minute
	// stickerPacksMax and stickersPerPackMax bound what one account keeps.
	stickerPacksMax    = 50
	stickersPerPackMax = 200
	// stickerPicturesPerTick bounds the pictures copied in one turn of the run
	// loop, so live messages and the outbox are not held up behind them.
	stickerPicturesPerTick = 3
)

// syncStickerPacks reads the account's packs when they are due and stores
// what changed. A wait the other app asks for comes back (skipBusy holds it);
// any other failure is logged and tried again later.
func (r *runner) syncStickerPacks(ctx context.Context) error {
	reader, ok := r.adapter.(bridge.StickerPackReader)
	if !ok || r.e.mediaSvc == nil || time.Now().Before(r.stickerPacksDue) {
		return nil
	}
	known, err := r.knownStickerPacks(ctx)
	if err != nil {
		return err
	}
	packs, err := reader.ListStickerPacks(ctx, r.acct, known)
	if err != nil {
		if ctx.Err() != nil || isWait(err) {
			return err
		}
		r.stickerPacksDue = time.Now().Add(stickerPacksRetry)
		r.logger.Warn("reading the account's sticker packs failed; tried again later", "reason", err.Error())
		return nil
	}
	if err := r.storeStickerPacks(ctx, packs); err != nil {
		return err
	}
	r.stickerPacksDue = time.Now().Add(stickerPacksEvery)
	return nil
}

// knownStickerPacks are the stored packs of the account and their hashes.
func (r *runner) knownStickerPacks(ctx context.Context) (map[string]int64, error) {
	rows, err := r.e.db.pool.Query(ctx, `SELECT set_name, app_hash FROM sticker_packs WHERE account_id = $1`, r.account.ID)
	if err != nil {
		return nil, fmt.Errorf("bridge: read sticker packs: %w", err)
	}
	known := map[string]int64{}
	var name string
	var hash int64
	if _, err := pgx.ForEachRow(rows, []any{&name, &hash}, func() error {
		known[name] = hash
		return nil
	}); err != nil {
		return nil, fmt.Errorf("bridge: read sticker packs: %w", err)
	}
	return known, nil
}

// storeStickerPacks makes the account's stored packs what the app listed: a
// pack gone is dropped, an unchanged one only takes its new place, a changed
// one gets its stickers again, keeping the picture of a sticker it still has.
func (r *runner) storeStickerPacks(ctx context.Context, packs []bridge.StickerPack) error {
	names := []string{} // not nil: ANY of NULL would keep every pack
	seen := map[string]bool{}
	var kept []bridge.StickerPack
	for _, p := range packs {
		if len(kept) == stickerPacksMax {
			break
		}
		if !stickers.ValidSetName(p.Name) || seen[p.Name] {
			continue
		}
		seen[p.Name] = true
		names = append(names, p.Name)
		kept = append(kept, p)
	}
	return pgx.BeginFunc(ctx, r.e.db.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM sticker_packs WHERE account_id = $1 AND NOT (set_name = ANY($2))`,
			r.account.ID, names); err != nil {
			return fmt.Errorf("bridge: drop sticker packs: %w", err)
		}
		for i, p := range kept {
			if err := storeStickerPack(ctx, tx, r.e.cfg.TenantID, r.account.OwnerID, r.account.ID, i, p); err != nil {
				return err
			}
		}
		return nil
	})
}

// storeStickerPack writes one pack of the account at place position.
func storeStickerPack(ctx context.Context, tx pgx.Tx, tenant string, owner, account int64, position int, p bridge.StickerPack) error {
	title := clip(p.Title, 256)
	if title == "" {
		title = p.Name
	}
	if p.Unchanged {
		if _, err := tx.Exec(ctx, `UPDATE sticker_packs SET position = $3, title = $4, updated_at = now()
			WHERE account_id = $1 AND set_name = $2`, account, p.Name, position, title); err != nil {
			return fmt.Errorf("bridge: store sticker pack: %w", err)
		}
		return nil
	}
	var packID int64
	if err := tx.QueryRow(ctx, `
		INSERT INTO sticker_packs (tenant_id, owner_id, account_id, set_name, title, position, app_hash)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
		ON CONFLICT (tenant_id, owner_id, account_id, set_name)
			DO UPDATE SET title = excluded.title, position = excluded.position, app_hash = excluded.app_hash, updated_at = now()
		RETURNING id`, tenant, owner, account, p.Name, title, position, p.Hash).Scan(&packID); err != nil {
		return fmt.Errorf("bridge: store sticker pack: %w", err)
	}
	var (
		positions          []int32
		docs, emojis, mime []string
		refs               []string
	)
	for _, s := range p.Stickers {
		if len(positions) == stickersPerPackMax {
			break
		}
		if s.Position <= 0 || !digitsOnly(s.DocumentID) || s.Ref == "" || len(s.Ref) > 256 {
			continue
		}
		positions = append(positions, int32(s.Position))
		docs, emojis, mime, refs = append(docs, s.DocumentID), append(emojis, clip(s.Emoji, 64)), append(mime, s.MimeType), append(refs, s.Ref)
	}
	// A sticker still in the pack keeps its picture (same document); a moved or new
	// one is copied again.
	if _, err := tx.Exec(ctx, `
		WITH old AS (DELETE FROM sticker_pack_items WHERE pack_id = $1 RETURNING document_id, file_id, copy_failed)
		INSERT INTO sticker_pack_items (pack_id, position, document_id, emoji, mime_type, app_ref, file_id, copy_failed)
		SELECT $1, x.position, x.document_id, x.emoji, x.mime_type, x.app_ref, o.file_id, coalesce(o.copy_failed, false)
		FROM unnest($2::int[], $3::text[], $4::text[], $5::text[], $6::text[]) AS x(position, document_id, emoji, mime_type, app_ref)
		LEFT JOIN LATERAL (SELECT file_id, copy_failed FROM old WHERE old.document_id = x.document_id LIMIT 1) o ON true`,
		packID, positions, docs, emojis, mime, refs); err != nil {
		return fmt.Errorf("bridge: store stickers: %w", err)
	}
	return nil
}

// copyStickerPicturesNext copies up to stickerPicturesPerTick pictures of the
// account's packs not copied yet, first pack first. A sticker whose copy
// fails is marked and left out of the picker until its pack changes.
func (r *runner) copyStickerPicturesNext(ctx context.Context) error {
	if _, ok := r.adapter.(bridge.StickerPackReader); !ok || r.e.mediaSvc == nil {
		return nil
	}
	rows, err := r.e.db.pool.Query(ctx, `
		SELECT si.pack_id, si.position, si.mime_type, si.app_ref
		FROM sticker_pack_items si JOIN sticker_packs sp ON sp.id = si.pack_id
		WHERE sp.account_id = $1 AND si.file_id IS NULL AND NOT si.copy_failed
		ORDER BY sp.position, si.position LIMIT $2`, r.account.ID, stickerPicturesPerTick)
	if err != nil {
		return fmt.Errorf("bridge: stickers to copy: %w", err)
	}
	type todo struct {
		pack     int64
		position int32
		mime     string
		ref      string
	}
	var list []todo
	var t todo
	if _, err := pgx.ForEachRow(rows, []any{&t.pack, &t.position, &t.mime, &t.ref}, func() error {
		list = append(list, t)
		return nil
	}); err != nil {
		return fmt.Errorf("bridge: stickers to copy: %w", err)
	}
	for _, t := range list {
		fileID, err := r.copyStickerPicture(ctx, t.mime, t.ref)
		if err != nil {
			return err
		}
		if _, err := r.e.db.pool.Exec(ctx, `
			UPDATE sticker_pack_items SET file_id = $3, copy_failed = $3::bigint IS NULL WHERE pack_id = $1 AND position = $2`,
			t.pack, t.position, fileID); err != nil {
			return fmt.Errorf("bridge: record sticker picture: %w", err)
		}
	}
	return nil
}

// copyStickerPicture downloads one sticker through the adapter and stores it
// as a file of the account's owner (named sticker.*, which the apps draw
// bare). It returns the file's id, or nil when the sticker cannot be copied
// (a kind Chat cannot show, too big, a failure); a wait comes back as the error.
func (r *runner) copyStickerPicture(ctx context.Context, mime, ref string) (*int64, error) {
	med := bridge.Media{Ref: ref, Kind: "sticker", MimeType: mime, Name: stickerName(mime)}
	if med.Name == "" {
		return nil, nil
	}
	content, err := r.copyFile(ctx, bridge.Message{Media: []bridge.Media{med}})
	if err != nil {
		return nil, err
	}
	public := content.GetMedia().GetFileId()
	if public == "" {
		return nil, nil
	}
	var id int64
	if err := r.e.db.pool.QueryRow(ctx, `SELECT id FROM files WHERE public_id = $1`, public).Scan(&id); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("bridge: sticker picture: %w", err)
	}
	return &id, nil
}

// stickerName is the file name of a sticker of type mime, "" for one Chat
// does not keep in a picker (animated Lottie).
func stickerName(mime string) string {
	switch mime {
	case "image/webp":
		return "sticker.webp"
	case "image/png":
		return "sticker.png"
	case "video/webm":
		return "sticker.webm"
	}
	return ""
}

func digitsOnly(s string) bool {
	if s == "" || len(s) > 20 {
		return false
	}
	return strings.Trim(s, "0123456789") == ""
}

// clip cuts s to at most n bytes on a character boundary.
func clip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}
