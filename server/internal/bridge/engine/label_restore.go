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
// were copied, and a photo, a video, a GIF or a document whose copy failed (the
// owner's storage was full). Any but a sticker's may start a caption
// ("[Ảnh]\ncaption"); a document's may name the file ("[Tệp: a.pdf]").
//
// namedDocument starts the label of a document that has a name.
var namedDocument = "[" + mediaLabels["document"] + ": "

// restoredKinds are the kinds whose label a restore looks for.
var restoredKinds = []string{"sticker", "photo", "video", "gif", "document"}

// restoreLabels are the labels of restoredKinds as a whole message, and
// restorePrefixes how a message starts when its label comes before a caption,
// or names a document.
var restoreLabels, restorePrefixes = func() (labels, prefixes []string) {
	for _, k := range restoredKinds {
		label := "[" + mediaLabels[k] + "]"
		labels = append(labels, label)
		if k != "sticker" {
			prefixes = append(prefixes, label+"\n")
		}
	}
	return labels, append(prefixes, namedDocument)
}()

// labelOf reads the label at the start of text: the kind of the file it stands
// for, the label itself (its whole first line) and a document's name. ok is
// false for a text that starts with no label a restore replaces.
func labelOf(text string) (kind, label, name string, ok bool) {
	label, _, _ = strings.Cut(text, "\n")
	if rest, named := strings.CutPrefix(label, namedDocument); named {
		name, closed := strings.CutSuffix(rest, "]")
		if !closed || strings.TrimSpace(name) == "" {
			return "", "", "", false
		}
		return "document", label, name, true
	}
	for _, k := range restoredKinds {
		if label == "["+mediaLabels[k]+"]" && (k != "sticker" || label == text) {
			return k, label, "", true
		}
	}
	return "", "", "", false
}

// labelsPerTick bounds the files restored in one turn of the run loop, so
// live messages and the outbox are not held up behind a long restore.
const labelsPerTick = 5

// labelRetryEvery is how long after the owner's storage refused a file the
// labels are looked for again: files deleted meanwhile make room.
var labelRetryEvery = 30 * time.Minute

// telegramAdapter is the adapter whose media ref is "<conversation>/<message id>",
// which is all the restore needs to fetch a file again.
const telegramAdapter = "telegram"

// queueLabelRestore lists the chats already imported, so their stickers,
// photos, videos, GIFs and documents that were imported as a label get their file. Only an adapter whose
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

// restoreLabelsNext gives up to labelsPerTick label-only files of
// the first queued chat their file, and drops the chat from the queue when
// none is left. A file Chat cannot show (animated Lottie), one over the copy
// limit or one that failed is tried once per run and keeps its label; one the owner's storage refused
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

// labelOnly reads the newest messages of l whose file is only a label of
// restoredKinds, that were not tried in this run.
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
			AND (m.text = ANY($3) OR EXISTS (SELECT 1 FROM unnest($4::text[]) p WHERE starts_with(m.text, p)))
			AND NOT (em.external_msg_id = ANY($5))
			-- A file dropped for its age comes back only when its owner asks (file_expiry.go).
			AND NOT EXISTS (SELECT 1 FROM external_expired_files x WHERE x.chat_id = em.chat_id AND x.seq = em.seq)
		ORDER BY em.seq DESC LIMIT $6`,
		r.account.ID, l.ExternalChat, restoreLabels, restorePrefixes, tried, labelsPerTick)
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
// it, keeping the caption and a document's name. A file that cannot be shown or
// fetched is left as it is; refused says the owner's storage had no room for it,
// or the file would take it past the share of the quota the owner is warned
// about: a restore leaves that last part for new files.
func (r *runner) restoreLabel(ctx context.Context, l *chatLink, s labelRow) (refused bool, err error) {
	kind, label, name, ok := labelOf(s.text)
	if !ok {
		return false, nil
	}
	return r.restoreFile(ctx, l, s, kind, label, name, nil)
}

// restoreFile fetches the file of kind (named name) of the message s again,
// stores it and gives it to the message in place of label, as restoreLabel
// tells; attached runs in the transaction that gave the message its file.
func (r *runner) restoreFile(ctx context.Context, l *chatLink, s labelRow, kind, label, name string, attached func(*chat.ImportTx) error) (refused bool, err error) {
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
	// A file over the copy limit is left to storeStream, which keeps its label.
	room := true
	if size := stream.Size(); size <= r.e.cfg.MediaMaxBytes {
		room, err = r.e.mediaSvc.RoomBelowNotice(ctx, r.account.OwnerID, size)
	}
	if err != nil || !room {
		_ = stream.Close()
		if err != nil {
			return false, err
		}
		// Looked at again labelRetryEvery later, like a file the storage refused.
		r.quotaRefusedAt = time.Now()
		r.logger.Info("restoring files waits: the owner's storage is almost full", "kind", kind)
		return true, nil
	}
	med := bridge.Media{Kind: kind, MimeType: stream.MimeType(), Name: name}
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
		ok, err := it.Attach(ctx, s.seq, chat.ImportMessage{Text: text, Entities: ents,
			Content: &appv1.Message{Media: stored.Media, LinkPreview: old.GetLinkPreview()}})
		if err != nil || !ok || attached == nil {
			return err
		}
		return attached(it)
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
