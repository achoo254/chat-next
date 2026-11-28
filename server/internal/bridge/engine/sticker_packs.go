package engine

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"
	"unicode/utf8"

	"app.local/server/internal/bridge"
	"app.local/server/internal/media"
	"app.local/server/internal/stickers"
	"github.com/jackc/pgx/v5"
)

// The sticker packs the account installed in the other app are read into
// sticker_packs (owner: the account's owner, who alone sees them in the
// picker). Their pictures are copied only for a pack the owner opens in the
// picker (sticker_packs.wanted_at), a few at a time. Nothing here ends the
// account's run: a failure is logged and tried again later.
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
	// stickerWantedFor is how long an opened pack has its pictures copied.
	stickerWantedFor = time.Hour
	// stickerPictureMax is the largest sticker file copied (Telegram's video
	// stickers are at most 256 KB).
	stickerPictureMax = 1 << 20
)

// syncStickerPacks reads the account's packs when they are due and stores
// what changed. A wait the other app asks for comes back (skipBusy holds it),
// after storing the packs read before it; any other failure is logged and
// tried again after stickerPacksRetry.
func (r *runner) syncStickerPacks(ctx context.Context) error {
	reader, ok := r.adapter.(bridge.StickerPackReader)
	if !ok || r.e.mediaSvc == nil {
		return nil
	}
	if !r.stickerPacksLoaded {
		due, err := r.stickerPacksDueAt(ctx)
		if err != nil {
			return r.stickerPacksFailed(ctx, "reading when the sticker packs are due", err)
		}
		r.stickerPacksDue, r.stickerPacksLoaded = due, true
	}
	if time.Now().Before(r.stickerPacksDue) {
		return nil
	}
	known, err := r.knownStickerPacks(ctx)
	if err != nil {
		return r.stickerPacksFailed(ctx, "reading the stored sticker packs", err)
	}
	packs, err := reader.ListStickerPacks(ctx, r.acct, known, stickerPacksMax)
	if err != nil {
		if len(packs) > 0 && ctx.Err() == nil {
			// What was read before the failure is kept, so the next read goes on from there.
			if serr := r.storeStickerPacks(ctx, packs); serr != nil {
				r.logger.Warn("storing the sticker packs read so far failed", "reason", serr.Error())
			}
		}
		if ctx.Err() != nil || isWait(err) {
			return err
		}
		return r.stickerPacksFailed(ctx, "reading the account's sticker packs", err)
	}
	if err := r.storeStickerPacks(ctx, packs); err != nil {
		return r.stickerPacksFailed(ctx, "storing the account's sticker packs", err)
	}
	if _, err := r.e.db.pool.Exec(ctx, `
		INSERT INTO sticker_pack_reads (account_id, read_at) VALUES ($1, now())
		ON CONFLICT (account_id) DO UPDATE SET read_at = excluded.read_at`, r.account.ID); err != nil {
		return r.stickerPacksFailed(ctx, "recording the sticker pack read", err)
	}
	r.stickerPacksDue = time.Now().Add(stickerPacksEvery)
	return nil
}

// stickerPacksFailed logs a failure of the sticker pack sync and puts the next
// try off; only the end of the run comes back as an error.
func (r *runner) stickerPacksFailed(ctx context.Context, what string, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	r.stickerPacksDue = time.Now().Add(stickerPacksRetry)
	r.logger.Warn(what+" failed; tried again later", "reason", err.Error())
	return nil
}

// stickerPacksDueAt is when the account's packs are read next: stickerPacksEvery
// after the last full read, now when there was none.
func (r *runner) stickerPacksDueAt(ctx context.Context) (time.Time, error) {
	var at time.Time
	err := r.e.db.pool.QueryRow(ctx, `SELECT read_at FROM sticker_pack_reads WHERE account_id = $1`, r.account.ID).Scan(&at)
	if errors.Is(err, pgx.ErrNoRows) {
		return time.Time{}, nil
	}
	if err != nil {
		return time.Time{}, fmt.Errorf("bridge: sticker pack read time: %w", err)
	}
	return at.Add(stickerPacksEvery), nil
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

// copiedSticker is what a stored sticker keeps when its pack is read again.
type copiedSticker struct {
	file   *int64
	failed bool
}

// storeStickerPack writes one pack of the account at place position. The
// stickers are replaced in three steps of one transaction (read the old ones,
// delete them, insert the new), so a sticker that moved within the pack keeps
// its picture and no step depends on another's order.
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
	rows, err := tx.Query(ctx, `SELECT document_id, file_id, copy_failed FROM sticker_pack_items WHERE pack_id = $1 FOR UPDATE`, packID)
	if err != nil {
		return fmt.Errorf("bridge: read stickers: %w", err)
	}
	old := map[string]copiedSticker{}
	var (
		doc    string
		file   *int64
		failed bool
	)
	if _, err := pgx.ForEachRow(rows, []any{&doc, &file, &failed}, func() error {
		if _, ok := old[doc]; !ok {
			old[doc] = copiedSticker{file: file, failed: failed}
		}
		return nil
	}); err != nil {
		return fmt.Errorf("bridge: read stickers: %w", err)
	}
	if _, err := tx.Exec(ctx, `DELETE FROM sticker_pack_items WHERE pack_id = $1`, packID); err != nil {
		return fmt.Errorf("bridge: replace stickers: %w", err)
	}
	var (
		positions          []int32
		docs, emojis, mime []string
		refs               []string
		files              []*int64
		fails              []bool
	)
	taken := map[int]bool{}
	for _, s := range p.Stickers {
		if len(positions) == stickersPerPackMax {
			break
		}
		if s.Position <= 0 || taken[s.Position] || !digitsOnly(s.DocumentID) || s.Ref == "" || len(s.Ref) > 256 {
			continue
		}
		taken[s.Position] = true
		was := old[s.DocumentID]
		positions = append(positions, int32(s.Position))
		docs, emojis, mime, refs = append(docs, s.DocumentID), append(emojis, clip(s.Emoji, 64)), append(mime, s.MimeType), append(refs, s.Ref)
		files, fails = append(files, was.file), append(fails, was.failed)
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO sticker_pack_items (pack_id, position, document_id, emoji, mime_type, app_ref, file_id, copy_failed)
		SELECT $1, x.position, x.document_id, x.emoji, x.mime_type, x.app_ref, x.file_id, x.copy_failed
		FROM unnest($2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::bigint[], $8::boolean[])
			AS x(position, document_id, emoji, mime_type, app_ref, file_id, copy_failed)`,
		packID, positions, docs, emojis, mime, refs, files, fails); err != nil {
		return fmt.Errorf("bridge: store stickers: %w", err)
	}
	return nil
}

// copyStickerPicturesNext copies up to stickerPicturesPerTick pictures of the
// packs the owner opened in the picker in the last stickerWantedFor, the pack
// opened last first. It never waits in the loop: a wait the other app asks for
// comes back (skipBusy holds it), and when the owner's upload rate is spent
// the turn ends and the copy goes on at the next one. A sticker whose copy
// fails is marked and left out of the picker until its pack changes.
func (r *runner) copyStickerPicturesNext(ctx context.Context) error {
	if _, ok := r.adapter.(bridge.StickerPackReader); !ok || r.e.mediaSvc == nil {
		return nil
	}
	rows, err := r.e.db.pool.Query(ctx, `
		SELECT si.pack_id, si.position, si.mime_type, si.app_ref
		FROM sticker_pack_items si JOIN sticker_packs sp ON sp.id = si.pack_id
		WHERE sp.account_id = $1 AND sp.wanted_at > now() - $3::interval AND si.file_id IS NULL AND NOT si.copy_failed
		ORDER BY sp.wanted_at DESC, si.position LIMIT $2`, r.account.ID, stickerPicturesPerTick, stickerWantedFor.String())
	if err != nil {
		return r.stickerCopyFailed(ctx, err)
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
		return r.stickerCopyFailed(ctx, err)
	}
	for _, t := range list {
		fileID, again, err := r.copyStickerPicture(ctx, t.mime, t.ref)
		if err != nil {
			return err
		}
		if again {
			return nil
		}
		if _, err := r.e.db.pool.Exec(ctx, `
			UPDATE sticker_pack_items SET file_id = $3, copy_failed = $3::bigint IS NULL WHERE pack_id = $1 AND position = $2`,
			t.pack, t.position, fileID); err != nil {
			return r.stickerCopyFailed(ctx, err)
		}
	}
	return nil
}

func (r *runner) stickerCopyFailed(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	r.logger.Warn("copying sticker pictures failed; tried again at the next turn", "reason", err.Error())
	return nil
}

// copyStickerPicture downloads one sticker through the adapter and stores it as
// a file of the account's owner (named sticker.*, which the apps draw bare).
// It returns the file's id, or nil when the sticker cannot be copied (a kind
// Chat does not keep, too big, a failure); again is set when the owner's upload
// rate is spent, to try at the next turn. A wait the other app asks for comes
// back as the error.
func (r *runner) copyStickerPicture(ctx context.Context, mime, ref string) (fileID *int64, again bool, err error) {
	med := bridge.Media{Ref: ref, Kind: "sticker", MimeType: mime, Name: stickerName(mime)}
	kind, ok := uploadKind(med)
	if med.Name == "" || !ok {
		return nil, false, nil
	}
	stream, err := r.adapter.FetchMedia(ctx, r.acct, ref)
	if err != nil {
		if ctx.Err() != nil || isWait(err) {
			return nil, false, err
		}
		r.logger.Info("a sticker picture could not be read", "reason", err.Error())
		return nil, false, nil
	}
	defer func() { _ = stream.Close() }()
	if stream.Size() > stickerPictureMax {
		return nil, false, nil
	}
	body, unwatch := watched(ctx, stream)
	defer unwatch()
	file, err := r.e.mediaSvc.UploadStream(ctx, r.account.OwnerID, media.StreamUpload{
		Kind: kind, FileName: med.Name, Body: io.LimitReader(body, stickerPictureMax+1), MaxBytes: stickerPictureMax,
	})
	switch {
	case errors.Is(err, media.ErrRateLimited):
		return nil, true, nil
	case err != nil:
		if ctx.Err() != nil {
			return nil, false, ctx.Err()
		}
		r.logger.Info("a sticker picture could not be stored", "reason", err.Error())
		return nil, false, nil
	}
	return &file.ID, false, nil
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
