package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf16"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/bridge"
	"app.local/server/internal/chat"
	"google.golang.org/protobuf/proto"
)

// Labels a restore replaces with the file: a sticker imported before stickers
// were copied, and a photo whose copy failed (the owner's storage was full). A
// photo label may start a caption ("[Ảnh]\ncaption"); a sticker has none.
var (
	stickerLabel = "[" + mediaLabels["sticker"] + "]"
	photoLabel   = "[" + mediaLabels["photo"] + "]"
)

// labelsPerTick bounds the files restored in one turn of the run loop, so
// live messages and the outbox are not held up behind a long restore.
const labelsPerTick = 5

// labelRetryEvery is how long after the owner's storage refused a file the
// labels are looked for again: files deleted meanwhile make room.
var labelRetryEvery = 30 * time.Minute

// telegramAdapter is the adapter whose media ref is "<conversation>/<message id>",
// which is all the restore needs to fetch a file again.
const telegramAdapter = "telegram"

// queueLabelRestore lists the chats already imported, so their stickers and
// photos that were imported as a label get their file. Only an adapter whose
// media ref can be built from the message key takes part.
func (r *runner) queueLabelRestore(caughtUp []*chatLink) {
	if r.adapter.Name() != telegramAdapter || r.e.mediaSvc == nil {
		return
	}
	r.labelQueue = append(r.labelQueue[:0], caughtUp...)
	if r.labelTried == nil {
		r.labelTried = map[string]bool{}
	}
}

// requeueLabelsAfterQuota lists the imported chats again once labelRetryEvery
// passed since the owner's storage refused a file, whether by an import or a
// restore: the labels it left may now get their file.
func (r *runner) requeueLabelsAfterQuota() {
	if len(r.labelQueue) > 0 || r.quotaRefusedAt.IsZero() || time.Since(r.quotaRefusedAt) < labelRetryEvery {
		return
	}
	r.quotaRefusedAt = time.Time{}
	var caughtUp []*chatLink
	for _, l := range r.links {
		if l.BackfillDone {
			caughtUp = append(caughtUp, l)
		}
	}
	r.queueLabelRestore(caughtUp)
}

// restoreLabelsNext gives up to labelsPerTick label-only stickers and photos of
// the first queued chat their file, and drops the chat from the queue when
// none is left. A file Chat cannot show (animated Lottie) or one that failed
// is tried once per run and keeps its label; one the owner's storage refused
// stops the restore until requeueLabelsAfterQuota.
func (r *runner) restoreLabelsNext(ctx context.Context) error {
	r.requeueLabelsAfterQuota()
	if len(r.labelQueue) > 0 && !r.stickerMarksCleared {
		if err := r.clearStickerEditMarks(ctx); err != nil {
			return err
		}
		r.stickerMarksCleared = true
	}
	for len(r.labelQueue) > 0 {
		l := r.labelQueue[0]
		if r.links[l.ExternalChat] != l {
			r.labelQueue = r.labelQueue[1:]
			continue
		}
		rows, err := r.labelOnly(ctx, l)
		if err != nil {
			return err
		}
		if len(rows) == 0 {
			r.labelQueue = r.labelQueue[1:]
			continue
		}
		for _, row := range rows {
			refused, err := r.restoreLabel(ctx, l, row)
			if err != nil {
				return err
			}
			if refused {
				r.labelQueue = r.labelQueue[:0] // nothing fits until files are deleted
				return nil
			}
			r.labelTried[labelKey(l, row.msg)] = true
		}
		return nil
	}
	return nil
}

type labelRow struct {
	msg     string
	seq     int64
	text    string
	content []byte
}

func labelKey(l *chatLink, msg string) string { return l.ExternalChat + "/" + msg }

// labelOnly reads the newest messages of l whose file is only a label, a
// sticker's or a photo's, that were not tried in this run.
func (r *runner) labelOnly(ctx context.Context, l *chatLink) ([]labelRow, error) {
	tried := make([]string, 0, len(r.labelTried))
	prefix := labelKey(l, "")
	for k := range r.labelTried {
		if rest, ok := strings.CutPrefix(k, prefix); ok && rest != "" {
			tried = append(tried, rest)
		}
	}
	rows, err := r.e.db.pool.Query(ctx, `
		SELECT em.external_msg_id, em.seq, m.text, m.content
		FROM external_messages em
		JOIN messages m ON m.chat_id = em.chat_id AND m.seq = em.seq
		WHERE em.account_id = $1 AND em.external_chat_id = $2
			AND m.deleted_at IS NULL AND m.media_kind = 0
			AND (m.text = ANY($3) OR starts_with(m.text, $4))
			AND NOT (em.external_msg_id = ANY($5))
		ORDER BY em.seq DESC LIMIT $6`,
		r.account.ID, l.ExternalChat, []string{stickerLabel, photoLabel}, photoLabel+"\n", tried, labelsPerTick)
	if err != nil {
		return nil, fmt.Errorf("bridge: label-only files: %w", err)
	}
	defer rows.Close()
	var out []labelRow
	for rows.Next() {
		var s labelRow
		if err := rows.Scan(&s.msg, &s.seq, &s.text, &s.content); err != nil {
			return nil, fmt.Errorf("bridge: label-only files: %w", err)
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// restoreLabel fetches the file again, stores it and replaces the label with
// it, keeping a photo's caption. A file that cannot be shown or fetched is
// left as it is; refused says the owner's storage had no room for it.
func (r *runner) restoreLabel(ctx context.Context, l *chatLink, s labelRow) (refused bool, err error) {
	kind, label := "photo", photoLabel
	if s.text == stickerLabel {
		kind, label = "sticker", stickerLabel
	}
	stream, err := retryRateLimit(ctx, func() (bridge.MediaStream, error) {
		return r.adapter.FetchMedia(ctx, r.acct, l.ExternalChat+"/"+s.msg)
	})
	var wait *bridge.RateLimitError
	if errors.As(err, &wait) {
		return false, err
	}
	if err != nil {
		r.logger.Warn("restoring a file failed; it keeps its label", "kind", kind, "reason", err.Error())
		return false, nil
	}
	med := bridge.Media{Kind: kind, MimeType: stream.MimeType()}
	upload, ok := uploadKind(med)
	if !ok {
		_ = stream.Close()
		return false, nil
	}
	before := r.quotaRefusedAt
	stored, err := r.storeStream(ctx, med, upload, stream)
	if err != nil || stored == nil {
		return r.quotaRefusedAt != before, err
	}
	var old appv1.Message
	if len(s.content) > 0 {
		if err := proto.Unmarshal(s.content, &old); err != nil {
			return false, fmt.Errorf("bridge: decode a labelled message: %w", err)
		}
	}
	text, ents := withoutLabel(label, s.text, old.GetEntities())
	return false, r.withLink(ctx, l, func(it *chat.ImportTx) error {
		_, err := it.Attach(ctx, s.seq, chat.ImportMessage{Text: text, Entities: ents,
			Content: &appv1.Message{Media: stored.Media, LinkPreview: old.GetLinkPreview()}})
		return err
	})
}

// withoutLabel takes label (and the line break after it) off the start of
// text, moving the entities back with it: the reverse of withLabel.
func withoutLabel(label, text string, ents []*appv1.MessageEntity) (string, []*appv1.MessageEntity) {
	prefix := label
	if text != label {
		prefix += "\n"
	}
	rest, ok := strings.CutPrefix(text, prefix)
	if !ok {
		return text, ents
	}
	shift := int32(len(utf16.Encode([]rune(prefix))))
	moved := make([]*appv1.MessageEntity, 0, len(ents))
	for _, e := range ents {
		if e.GetOffset() < shift {
			continue
		}
		c := proto.Clone(e).(*appv1.MessageEntity)
		c.Offset -= shift
		moved = append(moved, c)
	}
	return rest, moved
}

// clearStickerEditMarks takes the "edited" mark off the stickers that were
// given their picture before Attach existed (they went through Edit). A sticker
// cannot be edited by anyone, and a restored one is the only message of the
// account with a file named like a sticker, so the mark on it is never a real one.
func (r *runner) clearStickerEditMarks(ctx context.Context) error {
	if _, err := r.e.db.pool.Exec(ctx, `
		UPDATE messages m SET edit_date = NULL, changed_at = now()
		WHERE m.edit_date IS NOT NULL AND m.deleted_at IS NULL
			AND EXISTS (SELECT 1 FROM external_messages em
				WHERE em.account_id = $1 AND em.chat_id = m.chat_id AND em.seq = m.seq)
			AND EXISTS (SELECT 1 FROM message_files mf JOIN files f ON f.id = mf.file_id
				WHERE mf.chat_id = m.chat_id AND mf.seq = m.seq AND f.file_name LIKE 'sticker.%')`,
		r.account.ID); err != nil {
		return fmt.Errorf("bridge: clear sticker edit marks: %w", err)
	}
	return nil
}
