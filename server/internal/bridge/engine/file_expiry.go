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
	"app.local/server/internal/media"
	"github.com/jackc/pgx/v5"
	"google.golang.org/protobuf/proto"
)

// Chat keeps a file copied from the other app for fileRetention, counted from
// when the file was stored (files.created_at, which a copy of the same file
// starts again). Then the message keeps the label that stands for the file,
// as when the owner's storage was full, and the unreferenced-file collector
// deletes the object. A Telegram file can be fetched again when the owner
// asks (RestoreFile); a Zalo file cannot (ADR 0052).
var fileRetention = 7 * 24 * time.Hour

const (
	// expireEvery is how often files past the retention are looked for.
	expireEvery = 10 * time.Minute
	// expireBatch bounds the files of one pass, and expirePasses the passes of
	// one run: a first run over a long history spreads over several runs.
	expireBatch  = 100
	expirePasses = 10
)

// ExpireFiles takes the files kept longer than the retention off the messages
// that were copied from the other app, and reports how many messages lost
// their file. A file is taken only when nothing else uses it: every message
// that carries it was copied from the other app (not sent from Chat), and no
// profile or chat photo, sticker pack or link preview shows it. Nothing is
// taken while a backup runs. Running it again changes nothing more.
func (e *Engine) ExpireFiles(ctx context.Context) (int, error) {
	// A message deleted since its file was dropped needs no record of it.
	if _, err := e.db.pool.Exec(ctx, `
		DELETE FROM external_expired_files x WHERE NOT EXISTS (
			SELECT 1 FROM messages m WHERE m.chat_id = x.chat_id AND m.seq = x.seq AND m.deleted_at IS NULL)`); err != nil {
		return 0, fmt.Errorf("bridge: forget dropped files of deleted messages: %w", err)
	}
	total := 0
	ran, err := media.WhileRemovalAllowed(ctx, e.db.pool, func() error {
		for range expirePasses {
			n, full, err := e.expireBatch(ctx)
			total += n
			if err != nil || !full || n == 0 {
				return err
			}
		}
		return nil
	})
	if err == nil && !ran {
		e.logger.Info("dropping old copied files waits for a running backup")
	}
	return total, err
}

// expiringMessage is a message whose copied file is past the retention.
type expiringMessage struct {
	chatID, seq int64
	fileID      string
	accountID   int64
	owner       int64
	source      string
}

// expireBatch drops the files of up to expireBatch files past the retention;
// full says the batch was full, so more may wait.
func (e *Engine) expireBatch(ctx context.Context) (changed int, full bool, err error) {
	rows, err := e.db.pool.Query(ctx, `
		WITH due AS (
			SELECT f.id, f.public_id FROM files f
			WHERE f.tenant_id = $1 AND f.created_at < now() - $2::interval
				AND EXISTS (SELECT 1 FROM message_files mf WHERE mf.file_id = f.id)
				AND NOT EXISTS (SELECT 1 FROM link_preview_photos p WHERE p.file_id = f.id)
				AND NOT EXISTS (SELECT 1 FROM users u WHERE u.photo_file_id = f.id)
				AND NOT EXISTS (SELECT 1 FROM chats c WHERE c.photo_file_id = f.id)
				AND NOT EXISTS (SELECT 1 FROM sticker_pack_items s WHERE s.file_id = f.id)
				AND NOT EXISTS (
					SELECT 1 FROM message_files mf WHERE mf.file_id = f.id AND NOT (
						mf.role = 'media'
						AND NOT EXISTS (SELECT 1 FROM external_outbox o WHERE o.chat_id = mf.chat_id AND o.seq = mf.seq AND o.op = 'send')
						AND EXISTS (
							SELECT 1 FROM external_messages em
							JOIN external_accounts a ON a.id = em.account_id
							JOIN chats c ON c.id = em.chat_id AND c.deleted_at IS NULL
							JOIN chat_members cm ON cm.chat_id = em.chat_id AND cm.user_id = a.owner_id AND cm.left_at IS NULL
							JOIN messages m ON m.chat_id = em.chat_id AND m.seq = em.seq AND m.deleted_at IS NULL
							WHERE em.chat_id = mf.chat_id AND em.seq = mf.seq)))
			ORDER BY f.id LIMIT $3)
		SELECT DISTINCT ON (mf.chat_id, mf.seq) mf.chat_id, mf.seq, due.public_id, a.id, a.owner_id, a.source
		FROM due
		JOIN message_files mf ON mf.file_id = due.id
		JOIN external_messages em ON em.chat_id = mf.chat_id AND em.seq = mf.seq
		JOIN external_accounts a ON a.id = em.account_id
		ORDER BY mf.chat_id, mf.seq, a.id`, e.cfg.TenantID, fileRetention, expireBatch)
	if err != nil {
		return 0, false, fmt.Errorf("bridge: files past the retention: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (expiringMessage, error) {
		var m expiringMessage
		err := r.Scan(&m.chatID, &m.seq, &m.fileID, &m.accountID, &m.owner, &m.source)
		return m, err
	})
	if err != nil {
		return 0, false, fmt.Errorf("bridge: files past the retention: %w", err)
	}
	files := map[string]bool{}
	for start := 0; start < len(list); {
		end := start + 1
		for end < len(list) && list[end].chatID == list[start].chatID && list[end].owner == list[start].owner {
			end++
		}
		n, err := e.expireInChat(ctx, list[start:end])
		changed += n
		if err != nil {
			return changed, false, err
		}
		start = end
	}
	for _, m := range list {
		files[m.fileID] = true
	}
	return changed, len(files) == expireBatch, nil
}

// expireInChat drops the files of msgs, messages of one chat of one owner, in
// one transaction holding the chat's lock.
func (e *Engine) expireInChat(ctx context.Context, msgs []expiringMessage) (int, error) {
	changed := 0
	err := e.chat.WithImport(ctx, msgs[0].chatID, msgs[0].owner, func(it *chat.ImportTx) error {
		changed = 0
		for _, m := range msgs {
			ok, err := e.expireMessage(ctx, it, m)
			if err != nil {
				return err
			}
			if ok {
				changed++
			}
		}
		return nil
	})
	if errors.Is(err, chat.ErrImportChatGone) {
		// Left between the look and the lock: looked at again at the next run.
		e.logger.Info("a chat with old copied files is gone; its files wait", "chat_id", msgs[0].chatID)
		return 0, nil
	}
	return changed, err
}

// expireMessage replaces the file of one message with its label and records
// why the label is there.
func (e *Engine) expireMessage(ctx context.Context, it *chat.ImportTx, m expiringMessage) (bool, error) {
	var text string
	var raw []byte
	if err := it.Tx().QueryRow(ctx, `SELECT text, content FROM messages WHERE chat_id = $1 AND seq = $2`, m.chatID, m.seq).Scan(&text, &raw); err != nil {
		return false, fmt.Errorf("bridge: load a message with an old file: %w", err)
	}
	var content appv1.Message
	if len(raw) > 0 {
		if err := proto.Unmarshal(raw, &content); err != nil {
			return false, fmt.Errorf("bridge: decode a message with an old file: %w", err)
		}
	}
	kind, name := expiredKind(&content)
	label := labelFor(bridge.Message{Media: []bridge.Media{{Kind: kind, Name: name}}}, false)
	newText, ents := withLabelOf(label, text, content.GetEntities())
	restorable := e.restorable(m.source)
	dropped, err := it.DropFile(ctx, m.seq, m.fileID, newText, ents, restorable)
	if err != nil || !dropped {
		return false, err
	}
	if _, err := it.Tx().Exec(ctx, `
		INSERT INTO external_expired_files (chat_id, seq, account_id, kind, file_name) VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (chat_id, seq) DO UPDATE SET account_id = excluded.account_id, kind = excluded.kind,
			file_name = excluded.file_name, expired_at = now(), restore_requested_at = NULL`,
		m.chatID, m.seq, m.accountID, kind, name); err != nil {
		return false, fmt.Errorf("bridge: record a dropped file: %w", err)
	}
	return true, nil
}

// restorable reports whether the files of an account of source can be
// fetched again: only Telegram's, whose message key is all a fetch needs.
func (e *Engine) restorable(source string) bool {
	a := e.adapters[source]
	return a != nil && a.Name() == telegramAdapter && e.mediaSvc != nil
}

// expiredKind is the bridge's kind of the file a message carries (the one its
// label names) and the file's name, as the bridge stored it: a sticker and a
// GIF are told by the name fileNameOf gave them.
func expiredKind(c *appv1.Message) (kind, name string) {
	m := c.GetMedia()
	name = m.GetFileName()
	if c.GetSticker() != nil || strings.HasPrefix(name, "sticker.") {
		return "sticker", name
	}
	if _, _, ok := gifOfType(m.GetMimeType()); ok && strings.HasPrefix(name, "gif.") {
		return "gif", name
	}
	switch m.GetKind() {
	case appv1.MediaKind_MEDIA_KIND_PHOTO:
		return "photo", name
	case appv1.MediaKind_MEDIA_KIND_VIDEO:
		return "video", name
	case appv1.MediaKind_MEDIA_KIND_VOICE:
		return "voice", name
	case appv1.MediaKind_MEDIA_KIND_AUDIO:
		return "audio", name
	}
	return "document", name
}

// withLabelOf puts label (and a line break when there is text) before the
// text, moving Chat's entities with it: withLabel for a stored message, and
// the reverse of withoutLabel.
func withLabelOf(label, text string, ents []*appv1.MessageEntity) (string, []*appv1.MessageEntity) {
	prefix := label
	if text != "" {
		prefix += "\n"
	}
	shift := int32(len(utf16.Encode([]rune(prefix))))
	moved := make([]*appv1.MessageEntity, len(ents))
	for i, e := range ents {
		c := proto.Clone(e).(*appv1.MessageEntity)
		c.Offset += shift
		moved[i] = c
	}
	return prefix + text, moved
}

// RestoreFile asks for the file of a message of a chat of owner that was
// dropped for its age to be fetched again; the account's sync takes the
// request (restoreRequestedNext). ErrNotFound when the message has no such
// file or its account is not owner's or not signed in; ErrFeatureUnsupported
// when the app keeps nothing Chat can fetch the file with (Zalo).
func (e *Engine) RestoreFile(ctx context.Context, owner, chatID, seq int64) error {
	var source string
	err := e.db.pool.QueryRow(ctx, `
		SELECT a.source FROM external_expired_files x JOIN external_accounts a ON a.id = x.account_id
		WHERE x.chat_id = $1 AND x.seq = $2 AND a.owner_id = $3 AND a.status = 'active'`, chatID, seq, owner).Scan(&source)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return fmt.Errorf("bridge: dropped file: %w", err)
	}
	if !e.restorable(source) {
		return ErrFeatureUnsupported
	}
	if _, err := e.db.pool.Exec(ctx, `
		UPDATE external_expired_files SET restore_requested_at = coalesce(restore_requested_at, now())
		WHERE chat_id = $1 AND seq = $2`, chatID, seq); err != nil {
		return fmt.Errorf("bridge: ask for a dropped file: %w", err)
	}
	return nil
}

// requestedRestore is a dropped file its owner asked for again.
type requestedRestore struct {
	labelRow
	chatID       int64
	kind, name   string
	externalChat string
	gone         bool
}

// restoreRequestedNext fetches again up to labelsPerTick files their owner
// asked for (RestoreFile), through the path that gives a label its file. The
// request is answered either way: a file the app no longer has, or one the
// owner's storage has no room for, keeps its label, and the owner may ask again.
func (r *runner) restoreRequestedNext(ctx context.Context) error {
	if r.adapter.Name() != telegramAdapter || r.e.mediaSvc == nil {
		return nil
	}
	rows, err := r.e.db.pool.Query(ctx, `
		SELECT x.chat_id, x.seq, x.kind, x.file_name, coalesce(em.external_chat_id, ''), coalesce(em.external_msg_id, ''),
			coalesce(m.text, ''), m.content, m.chat_id IS NULL OR m.deleted_at IS NOT NULL
		FROM external_expired_files x
		LEFT JOIN messages m ON m.chat_id = x.chat_id AND m.seq = x.seq
		LEFT JOIN LATERAL (
			SELECT external_chat_id, external_msg_id FROM external_messages
			WHERE account_id = x.account_id AND chat_id = x.chat_id AND seq = x.seq
			ORDER BY external_msg_id LIMIT 1) em ON true
		WHERE x.account_id = $1 AND x.restore_requested_at IS NOT NULL
		ORDER BY x.restore_requested_at LIMIT $2`, r.account.ID, labelsPerTick)
	if err != nil {
		return fmt.Errorf("bridge: requested files: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (requestedRestore, error) {
		var q requestedRestore
		err := row.Scan(&q.chatID, &q.seq, &q.kind, &q.name, &q.externalChat, &q.msg, &q.text, &q.content, &q.gone)
		return q, err
	})
	if err != nil {
		return fmt.Errorf("bridge: requested files: %w", err)
	}
	for _, q := range list {
		l := r.links[q.externalChat]
		if q.gone || q.msg == "" {
			if _, err := r.e.db.pool.Exec(ctx, `DELETE FROM external_expired_files WHERE chat_id = $1 AND seq = $2`, q.chatID, q.seq); err != nil {
				return fmt.Errorf("bridge: forget a dropped file: %w", err)
			}
			continue
		}
		refused := false
		if l != nil && l.ChatID == q.chatID {
			label := labelFor(bridge.Message{Media: []bridge.Media{{Kind: q.kind, Name: q.name}}}, false)
			refused, err = r.restoreFile(ctx, l, q.labelRow, q.kind, label, q.name, func(it *chat.ImportTx) error {
				_, err := it.Tx().Exec(ctx, `DELETE FROM external_expired_files WHERE chat_id = $1 AND seq = $2`, q.chatID, q.seq)
				return err
			})
			if err != nil {
				return err
			}
		}
		// Answered: a file still missing is asked for again by its owner.
		if _, err := r.e.db.pool.Exec(ctx, `UPDATE external_expired_files SET restore_requested_at = NULL WHERE chat_id = $1 AND seq = $2`,
			q.chatID, q.seq); err != nil {
			return fmt.Errorf("bridge: answer a requested file: %w", err)
		}
		if refused {
			return nil
		}
	}
	return nil
}
