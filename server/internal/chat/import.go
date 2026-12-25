package chat

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/entities"
	"app.local/server/internal/linkpreview"
	"app.local/server/internal/media"
	"github.com/jackc/pgx/v5"
	"google.golang.org/protobuf/proto"
)

// importBatchMax bounds the messages of one Append: a transaction holds the
// chat row's lock for its whole length.
const importBatchMax = 500

// ErrImportChatGone reports that the chat an import writes into is deleted,
// unknown or not one the import may write to. It is permanent: the bridge
// stops syncing that chat instead of retrying.
var ErrImportChatGone = errors.New("chat: import target is gone")

// ImportMessage is a message of another app, already mapped to Chat ids.
type ImportMessage struct {
	// FromID is the puppet user of the sender, or the owner for the owner's
	// own messages.
	FromID int64
	// Date is when it was sent in the other app (never after now).
	Date time.Time
	Text string
	// Entities are exactly the spans the other app sent; nothing is detected
	// in the plain text.
	Entities []*appv1.MessageEntity
	// ReplyToSeq is the seq of the replied message in this chat, 0 for none.
	ReplyToSeq int64
	// TopicID is the topic of a forum chat the message goes in (a topic made
	// with ImportTx.CreateTopic); 0 is the General topic. A chat without topics
	// takes only 0.
	TopicID int64
	// Notify makes a message of somebody else that just arrived notify like any new
	// message (push, and it counts as unread). History and the owner's own messages
	// never notify.
	Notify bool
	// Content carries parts the text cannot (media); its entities and silent
	// flag are replaced. A Content with an action is a system line: only the
	// action is kept, and it never notifies.
	Content *appv1.Message
	// Buttons are link buttons under the message, one slice per row. A button
	// Chat does not allow (a URL scheme it forbids, a limit exceeded) is
	// dropped; it never loses the message.
	Buttons [][]IntegrationButton
	// OwnerMention is whether the message mentions the owner (or replies to them) as the
	// other app says, and whether the owner saw it there. MentionUnknown leaves it to what
	// Chat finds in the message, read unless the message notifies.
	OwnerMention MentionState
}

// MentionState is how a message of another app mentions the owner of a synced chat.
type MentionState int

const (
	MentionUnknown MentionState = iota
	MentionNone
	MentionUnread
	MentionRead
)

// ImportTx is a transaction on one chat the bridge fills with messages of
// another app. The chat row is locked, so an import is serialized with
// every other write into the chat.
type ImportTx struct {
	t     *txn
	c     *chatRow
	owner int64
}

// Tx is the transaction, for the caller's own tables.
func (it *ImportTx) Tx() pgx.Tx { return it.t.tx }

// ChatID is the locked chat.
func (it *ImportTx) ChatID() int64 { return it.c.ID }

// WithImport runs fn in a transaction holding the lock of chatID, a live
// private, group or channel chat of the tenant that owner is a member of
// (ErrImportChatGone otherwise). A serialization failure retries fn.
func (s *Service) WithImport(ctx context.Context, chatID, owner int64, fn func(*ImportTx) error) error {
	_, err := s.inTx(ctx, func(t *txn) error {
		c, err := scanChat(t.tx.QueryRow(ctx, `SELECT `+chatColumns+` FROM `+chatFrom+`
			WHERE c.id = $1 AND c.tenant_id = $2 AND c.deleted_at IS NULL FOR UPDATE OF c`, chatID, s.cfg.TenantID))
		if isNoRows(err) {
			return ErrImportChatGone
		}
		if err != nil {
			return fmt.Errorf("chat: load chat: %w", err)
		}
		if c.Type != typePrivate && c.Type != typeGroup && c.Type != typeChannel {
			return ErrImportChatGone
		}
		var member bool
		if err := t.tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM chat_members WHERE chat_id = $1 AND user_id = $2 AND left_at IS NULL)`,
			chatID, owner).Scan(&member); err != nil {
			return fmt.Errorf("chat: import owner: %w", err)
		}
		if !member {
			return ErrImportChatGone
		}
		return fn(&ImportTx{t: t, c: c, owner: owner})
	})
	return err
}

// content validates msg and returns the stored text and content. Mentions
// of users who are not members of the chat are dropped, not rejected: the
// text still reads right and one odd span must not stop an import.
func (it *ImportTx) content(ctx context.Context, msg ImportMessage) (string, *appv1.Message, error) {
	// A system line of the other app carries only its action, like Chat's own.
	if action := msg.Content.GetAction(); action != nil {
		return "", &appv1.Message{Action: action, Silent: true}, nil
	}
	content := &appv1.Message{}
	if msg.Content != nil {
		content = &appv1.Message{Media: msg.Content.GetMedia(), ForwardFrom: msg.Content.GetForwardFrom(), Poll: pollDefinition(msg.Content.GetPoll()),
			ReplyQuote: importedQuote(msg.Content.GetReplyQuote())}
		if lp := msg.Content.GetLinkPreview(); lp != nil {
			// The other app's preview of the link, checked like a page Chat fetched; no image.
			if p, ok := linkpreview.FromApp(lp.GetUrl(), lp.GetSiteName(), lp.GetTitle(), lp.GetDescription()); ok {
				content.LinkPreview = &appv1.LinkPreview{Url: p.URL, SiteName: p.SiteName, Title: p.Title, Description: p.Description}
			}
		}
	}
	// A shared place or contact card Chat cannot keep is dropped, not the
	// message: with no text left, a label says what it was.
	content.Location = importedLocation(msg.Content.GetLocation())
	content.Contact = importedContact(msg.Content.GetContact())
	if !sharesCard(content) && strings.TrimSpace(msg.Text) == "" {
		if label := cardLabel(msg.Content); label != "" {
			msg.Text, msg.Entities = label, nil
		}
	}
	hasMedia := len(media.MessageFiles(content)) > 0 || content.Poll != nil || sharesCard(content)
	text, ents, err := it.t.s.validateEntities(msg.Text, msg.Entities, hasMedia)
	if err != nil && len(msg.Entities) > 0 {
		// A span Chat does not accept (a link scheme it forbids, overlapping
		// ranges) must not lose the message: it degrades to plain text.
		text, ents, err = it.t.s.validateEntities(msg.Text, nil, hasMedia)
	}
	if err != nil {
		return "", nil, err
	}
	if ents, err = it.keepMemberMentions(ctx, ents); err != nil {
		return "", nil, err
	}
	content.Entities = ents
	content.Silent = !msg.Notify
	content.ReplyMarkup = it.t.s.importKeyboard(msg.Buttons)
	return text, content, nil
}

// importKeyboard builds the keyboard of an imported message from the buttons
// that pass the same checks as an integration's, skipping the ones that do
// not. It is nil when none is left.
func (s *Service) importKeyboard(rows [][]IntegrationButton) *appv1.ReplyMarkup {
	var kept [][]IntegrationButton
	for _, row := range rows {
		var ok []IntegrationButton
		for _, b := range row {
			if len(ok) == inlineButtonsPerRow {
				break
			}
			if utf8.ValidString(b.Text) && b.Text != "" && utf8.RuneCountInString(b.Text) <= inlineButtonTextMax &&
				len(b.URL) <= inlineButtonURLBytes && entities.IsAllowedURL(b.URL, s.cfg.AppScheme) {
				ok = append(ok, b)
			}
		}
		if len(ok) > 0 && len(kept) < inlineRowsMax {
			kept = append(kept, ok)
		}
	}
	markup, err := s.inlineURLKeyboard(kept)
	if err != nil {
		return nil
	}
	return markup
}

func (it *ImportTx) keepMemberMentions(ctx context.Context, ents []*appv1.MessageEntity) ([]*appv1.MessageEntity, error) {
	ids := mentionedUsers(ents, 0)
	if len(ids) == 0 {
		return ents, nil
	}
	rows, err := it.t.tx.Query(ctx, `SELECT user_id FROM chat_members WHERE chat_id = $1 AND user_id = ANY($2) AND left_at IS NULL`, it.c.ID, ids)
	if err != nil {
		return nil, fmt.Errorf("chat: mentioned members: %w", err)
	}
	members, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return nil, fmt.Errorf("chat: mentioned members: %w", err)
	}
	ok := make(map[int64]bool, len(members))
	for _, id := range members {
		ok[id] = true
	}
	out := make([]*appv1.MessageEntity, 0, len(ents))
	for _, e := range ents {
		if e.GetType() == appv1.EntityType_ENTITY_TYPE_MENTION_NAME && !ok[e.GetUserId()] {
			continue
		}
		out = append(out, e)
	}
	return out, nil
}

// Append stores msgs, oldest first, as new messages of the chat and returns
// their seqs in the same order. Each keeps its original date; the chat keeps
// the date of its newest message. Messages are silent (no push) and the
// owner's read position moves to the newest, so an import adds no unread.
// Only the owner gets an update: puppet users have no log.
func (it *ImportTx) Append(ctx context.Context, msgs []ImportMessage) ([]int64, error) {
	if len(msgs) == 0 {
		return nil, nil
	}
	if len(msgs) > importBatchMax {
		return nil, errInvalid("an import batch holds at most %d messages", importBatchMax)
	}
	if err := it.checkTopics(ctx, msgs); err != nil {
		return nil, err
	}
	members, err := it.t.fanoutMembers(ctx, it.c)
	if err != nil {
		return nil, err
	}
	before := it.c.LastSeq
	seqs := make([]int64, len(msgs))
	for i, msg := range msgs {
		text, content, err := it.content(ctx, msg)
		if err != nil {
			return nil, err
		}
		if err := it.t.s.checkReply(ctx, it.t.tx, it.c.ID, msg.ReplyToSeq); err != nil {
			return nil, err
		}
		ev := it.t.event(kindMessageNew, it.c.ID, msg.FromID)
		posted, err := it.t.postMessage(ctx, ev, it.c, members, newMessage{
			fromID: msg.FromID, topicID: msg.TopicID, replyTo: msg.ReplyToSeq, text: text, content: content, date: msg.Date,
		})
		if err != nil {
			return nil, err
		}
		seqs[i] = posted.Seq
		if err := it.setOwnerMention(ctx, posted.Seq, msg.OwnerMention, msg.Notify); err != nil {
			return nil, err
		}
	}
	// A message that notifies stays unread; the rest of an import adds no unread.
	for _, msg := range msgs {
		if msg.Notify {
			return seqs, nil
		}
	}
	if err := it.markOwnerRead(ctx, before); err != nil {
		return nil, err
	}
	return seqs, nil
}

// markOwnerRead moves the owner's read position to the newest message, unless the owner had
// not read up to before (the newest message before this import): a message that notified
// earlier stays unread.
func (it *ImportTx) markOwnerRead(ctx context.Context, before int64) error {
	tag, err := it.t.tx.Exec(ctx, `
		INSERT INTO chat_read_states (chat_id, user_id, topic_id, read_inbox_max_seq) VALUES ($1, $2, 0, $3)
		ON CONFLICT (chat_id, user_id, topic_id) DO UPDATE
			SET read_inbox_max_seq = greatest(chat_read_states.read_inbox_max_seq, excluded.read_inbox_max_seq), updated_at = now()
			WHERE chat_read_states.read_inbox_max_seq >= $4`,
		it.c.ID, it.owner, it.c.LastSeq, before)
	if err != nil {
		return fmt.Errorf("chat: import read position: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return nil
	}
	return it.tellOwnerRead(ctx)
}

// tellOwnerRead sends the owner's sessions the read position the import just
// set. Each imported message reaches a session as a new message, which it
// counts as unread; without this update the count stays at the number of
// imported messages (999+ after a long history) although the server counts
// none unread. The counts are taken after pts allocation, as ReadHistory does.
func (it *ImportTx) tellOwnerRead(ctx context.Context) error {
	_, m, err := it.t.s.chatFor(ctx, it.t.tx, it.c.ID, it.owner, false)
	if err != nil {
		return fmt.Errorf("chat: import owner member: %w", err)
	}
	inbox := &appv1.UpdateRead{ChatId: it.c.ID, MaxSeq: it.c.LastSeq}
	ev := it.t.event(kindRead, it.c.ID, it.owner)
	it.t.toUsers(ev, []int64{it.owner}, &appv1.Update{Kind: &appv1.Update_Read{Read: inbox}})
	it.t.beforeWrite = append(it.t.beforeWrite, func(ctx context.Context) error {
		rs, err := it.t.s.readState(ctx, it.t.tx, it.c, m)
		if err != nil {
			return err
		}
		inbox.UnreadCount, inbox.UnreadMentionsCount, inbox.TopSeq = rs.unread, rs.mentions, rs.topSeq
		if it.c.SyncMode == syncLarge {
			inbox.ChatPts = rs.chatPts
		}
		return nil
	})
	return nil
}

// MarkPeerRead records that the other side of the chat read the owner's
// messages up to upToSeq: the owner's newest own message at or below it
// becomes the outbox read position (the second check mark). It never moves
// the position back, and does nothing when no message of the owner is newly
// read.
func (it *ImportTx) MarkPeerRead(ctx context.Context, upToSeq int64) error {
	var seq int64
	if err := it.t.tx.QueryRow(ctx, `
		SELECT coalesce(max(seq), 0) FROM messages
		WHERE chat_id = $1 AND from_id = $2 AND seq <= $3 AND deleted_at IS NULL`,
		it.c.ID, it.owner, upToSeq).Scan(&seq); err != nil {
		return fmt.Errorf("chat: newest read message: %w", err)
	}
	tag, err := it.t.tx.Exec(ctx, `
		UPDATE chat_members SET read_outbox_max_seq = $3
		WHERE chat_id = $1 AND user_id = $2 AND left_at IS NULL AND read_outbox_max_seq < $3`,
		it.c.ID, it.owner, seq)
	if err != nil {
		return fmt.Errorf("chat: outbox read position: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return nil
	}
	ev := it.t.event(kindRead, it.c.ID, it.owner)
	it.t.toUsers(ev, []int64{it.owner}, &appv1.Update{Kind: &appv1.Update_Read{Read: &appv1.UpdateRead{
		ChatId: it.c.ID, MaxSeq: seq, Outbox: true,
	}}})
	return nil
}

// Edit replaces the content of the message at seq, marking it edited. It is
// not bound by authorship or the edit window: the other app decides. It
// reports false, changing nothing, when the message is gone or the content
// is unchanged.
func (it *ImportTx) Edit(ctx context.Context, seq int64, msg ImportMessage) (bool, error) {
	text, content, err := it.content(ctx, msg)
	if err != nil {
		return false, err
	}
	m, err := it.t.s.liveMessage(ctx, it.t.tx, it.c.ID, seq)
	if isNotFound(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	// An edit changes the text; the file the message carries stays, and so does
	// whether it arrived silently: that is how it came, not part of what it says.
	var old appv1.Message
	if len(m.Content) > 0 {
		if err := proto.Unmarshal(m.Content, &old); err != nil {
			return false, fmt.Errorf("chat: decode message: %w", err)
		}
	}
	if content.Media == nil {
		content.Media = old.GetMedia()
	}
	if content.ForwardFrom == nil {
		content.ForwardFrom = old.GetForwardFrom()
	}
	if content.Poll == nil {
		content.Poll = old.GetPoll()
	}
	// What the message answers does not change with an edit.
	content.ReplyQuote = old.GetReplyQuote()
	// A live location moves with each edit; an edit that does not carry the
	// place or contact keeps the one the message has. A card Chat sent out as
	// text comes back in the edit's text: that part is the card, not text.
	if !sharesCard(msg.Content) && sharesCard(&old) {
		text, content.Entities = withoutCardText(text, content.GetEntities(), &old)
	}
	if msg.Content.GetLocation() == nil {
		content.Location = old.GetLocation()
	}
	if msg.Content.GetContact() == nil {
		content.Contact = old.GetContact()
	} else if content.Contact != nil && content.Contact.Photo == nil {
		// An edit of a card whose picture was not copied again keeps the one it has.
		content.Contact.Photo = old.GetContact().GetPhoto()
	}
	content.Silent = old.GetSilent()
	// A file dropped for its age can still be fetched again after an edit of its caption.
	content.FileRestorable = old.GetFileRestorable() && content.Media == nil
	if m.Text == text && sameContent(m.Content, content) {
		return false, nil
	}
	// A live location's new point is not an edit of what the message says.
	edited := m.Text != text || !proto.Equal(withoutCard(&old), withoutCard(content))
	if err := it.t.rewriteMessage(ctx, it.c, 0, m, text, content, edited, false); err != nil {
		return false, err
	}
	if msg.OwnerMention != MentionUnknown {
		if err := it.setOwnerMention(ctx, seq, msg.OwnerMention, false); err != nil {
			return false, err
		}
		if err := it.tellOwnerMentions(ctx); err != nil {
			return false, err
		}
	}
	return true, nil
}

// setOwnerMention makes the owner's mention row of a message what the other app says.
// Without word from it, a message that does not notify (history, a silent import) leaves
// the mention Chat found read, as the read position the import moves would have.
func (it *ImportTx) setOwnerMention(ctx context.Context, seq int64, state MentionState, notify bool) error {
	if it.c.Type == typePrivate {
		return nil
	}
	var err error
	switch state {
	case MentionUnknown:
		if notify {
			return nil
		}
		_, err = it.t.tx.Exec(ctx, `UPDATE message_mentions SET read = true WHERE user_id = $1 AND chat_id = $2 AND seq = $3`,
			it.owner, it.c.ID, seq)
	case MentionNone:
		_, err = it.t.tx.Exec(ctx, `DELETE FROM message_mentions WHERE user_id = $1 AND chat_id = $2 AND seq = $3`,
			it.owner, it.c.ID, seq)
	default:
		_, err = it.t.tx.Exec(ctx, `
			INSERT INTO message_mentions (user_id, chat_id, seq, read) VALUES ($1, $2, $3, $4)
			ON CONFLICT (user_id, chat_id, seq) DO UPDATE SET read = excluded.read`,
			it.owner, it.c.ID, seq, state == MentionRead)
	}
	if err != nil {
		return fmt.Errorf("chat: owner mention: %w", err)
	}
	return nil
}

// SetOwnerMentions makes the owner's unread mentions of the chat the given messages, as
// the other app counts them: others the owner has become read, these unread. keepRead
// leaves a mention the owner saw in Chat read (a chat that does not tell the other app).
// It reports whether anything changed; the owner's sessions then get the new count.
func (it *ImportTx) SetOwnerMentions(ctx context.Context, unread []int64, keepRead bool) (bool, error) {
	if unread == nil {
		unread = []int64{}
	}
	tag, err := it.t.tx.Exec(ctx, `
		UPDATE message_mentions SET read = NOT (seq = ANY($3))
		WHERE user_id = $1 AND chat_id = $2 AND read = (seq = ANY($3)) AND NOT ($4 AND read)`, it.owner, it.c.ID, unread, keepRead)
	if err != nil {
		return false, fmt.Errorf("chat: owner mentions: %w", err)
	}
	added, err := it.t.tx.Exec(ctx, `
		INSERT INTO message_mentions (user_id, chat_id, seq)
		SELECT $1, $2, s FROM unnest($3::bigint[]) s
		WHERE EXISTS (SELECT 1 FROM messages WHERE chat_id = $2 AND seq = s)
		ON CONFLICT DO NOTHING`, it.owner, it.c.ID, unread)
	if err != nil {
		return false, fmt.Errorf("chat: owner mentions: %w", err)
	}
	if tag.RowsAffected()+added.RowsAffected() == 0 {
		return false, nil
	}
	return true, it.tellOwnerMentions(ctx)
}

// UnreadOwnerMentions counts the owner's unread mentions of the chat as Chat shows them.
func (it *ImportTx) UnreadOwnerMentions(ctx context.Context) (int, error) {
	_, m, err := it.t.s.chatFor(ctx, it.t.tx, it.c.ID, it.owner, false)
	if err != nil {
		return 0, fmt.Errorf("chat: import owner member: %w", err)
	}
	rs, err := it.t.s.readState(ctx, it.t.tx, it.c, m)
	if err != nil {
		return 0, err
	}
	return int(rs.mentions), nil
}

// tellOwnerMentions sends the owner's sessions the count of mentions after this change.
func (it *ImportTx) tellOwnerMentions(ctx context.Context) error {
	_, m, err := it.t.s.chatFor(ctx, it.t.tx, it.c.ID, it.owner, false)
	if err != nil {
		return fmt.Errorf("chat: import owner member: %w", err)
	}
	it.t.tellReadCounts(it.c, m)
	return nil
}

// Attach gives the message at seq the file in msg and clears its text, without
// marking it edited: the message is the same one the other app sent, now with
// the file it could not carry when it was imported. It reports false, changing
// nothing, when the message is gone.
func (it *ImportTx) Attach(ctx context.Context, seq int64, msg ImportMessage) (bool, error) {
	text, content, err := it.content(ctx, msg)
	if err != nil {
		return false, err
	}
	m, err := it.t.s.liveMessage(ctx, it.t.tx, it.c.ID, seq)
	if isNotFound(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var old appv1.Message
	if len(m.Content) > 0 {
		if err := proto.Unmarshal(m.Content, &old); err != nil {
			return false, fmt.Errorf("chat: decode message: %w", err)
		}
	}
	content.ForwardFrom = old.GetForwardFrom()
	content.ReplyQuote = old.GetReplyQuote()
	content.Silent = old.GetSilent()
	if content.ReplyMarkup == nil {
		// The buttons under the message came with it and stay with its file.
		content.ReplyMarkup = old.GetReplyMarkup()
	}
	if err := it.t.rewriteMessage(ctx, it.c, 0, m, text, content, false, false); err != nil {
		return false, err
	}
	return true, nil
}

// DropFile takes the file fileID off the message at seq, a message the other
// app sent whose copy Chat no longer keeps, and gives it text and ents instead
// (the label that stands for the file, then the caption). Everything else the
// message carries stays, and it is not marked edited. restorable sets
// Message.file_restorable: the file can be fetched again. It reports false,
// changing nothing, when the message is gone or no longer carries that file.
func (it *ImportTx) DropFile(ctx context.Context, seq int64, fileID, text string, ents []*appv1.MessageEntity, restorable bool) (bool, error) {
	m, err := it.t.s.liveMessage(ctx, it.t.tx, it.c.ID, seq)
	if isNotFound(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	content := &appv1.Message{}
	if len(m.Content) > 0 {
		if err := proto.Unmarshal(m.Content, content); err != nil {
			return false, fmt.Errorf("chat: decode message: %w", err)
		}
	}
	if fileID == "" || content.GetMedia().GetFileId() != fileID {
		return false, nil
	}
	// The spans were valid on the caption and only move with the label; a
	// text that no longer fits keeps the label alone, so the file still goes.
	clean, cleanEnts, err := it.t.s.validateEntities(text, ents, false)
	if err != nil {
		clean, cleanEnts, err = it.t.s.validateEntities(text, nil, false)
	}
	if err != nil {
		label, _, _ := strings.Cut(text, "\n")
		if clean, cleanEnts, err = it.t.s.validateEntities(label, nil, false); err != nil {
			return false, err
		}
	}
	content.Media, content.Sticker = nil, nil
	content.Entities = cleanEnts
	content.FileRestorable = restorable
	if err := it.t.rewriteMessage(ctx, it.c, 0, m, clean, content, false, false); err != nil {
		return false, err
	}
	return true, nil
}

// Delete removes the messages at seqs for everyone (silently skipping the
// ones already gone).
func (it *ImportTx) Delete(ctx context.Context, seqs []int64) error {
	if len(seqs) == 0 {
		return nil
	}
	return it.t.deleteMessages(ctx, it.c, true, 0, seqs)
}

// DeleteForOwner removes the messages at seqs like Delete, but leaves no placeholder
// for the owner: they are hidden from the owner first, so a client drops the row
// before the delete reaches it.
func (it *ImportTx) DeleteForOwner(ctx context.Context, seqs []int64) error {
	if len(seqs) == 0 {
		return nil
	}
	_, m, err := it.t.s.chatFor(ctx, it.t.tx, it.c.ID, it.owner, false)
	if err != nil {
		return fmt.Errorf("chat: import owner member: %w", err)
	}
	if err := it.t.hideMessages(ctx, it.c, m, it.owner, seqs); err != nil {
		return err
	}
	return it.Delete(ctx, seqs)
}

// SetReply points the message at seq to the message at replyTo, for a reply
// whose original arrived later. It changes nothing else (no edit mark).
func (it *ImportTx) SetReply(ctx context.Context, seq, replyTo int64) error {
	if _, err := it.t.tx.Exec(ctx, `UPDATE messages SET reply_to_seq = $3, changed_at = now()
		WHERE chat_id = $1 AND seq = $2 AND deleted_at IS NULL`, it.c.ID, seq, replyTo); err != nil {
		return fmt.Errorf("chat: set reply: %w", err)
	}
	return nil
}

// sameContent reports whether stored (the encoded content of a message)
// equals content, so an edit that changes nothing is not written.
func sameContent(stored []byte, content *appv1.Message) bool {
	var raw []byte
	if proto.Size(content) > 0 {
		var err error
		if raw, err = proto.Marshal(content); err != nil {
			return false
		}
	}
	return bytes.Equal(stored, raw)
}

// ImportedChat describes a chat the bridge creates for a conversation of
// another app.
type ImportedChat struct {
	// Kind is "private", "group" or "channel".
	Kind  string
	Title string
	// Peer is the puppet user of a private chat's other side.
	Peer int64
	// Forum makes a group a forum: it starts with the General topic and the
	// bridge opens the others as it learns them.
	Forum bool
}

// CreateImportedChat creates the chat of owner for an imported conversation
// and runs link in the same transaction, to record which conversation it
// is (a failure of link creates no chat). The chat has no creation message
// and starts with no activity (last_message_at at the epoch), so it is
// listed by the dates of what is imported into it, not by when it was made.
func (s *Service) CreateImportedChat(ctx context.Context, owner int64, ic ImportedChat, link func(tx pgx.Tx, chatID int64) error) (int64, error) {
	var typ string
	switch ic.Kind {
	case typePrivate, typeGroup, typeChannel:
		typ = ic.Kind
	default:
		return 0, errInvalid("an imported chat is private, group or channel")
	}
	title := ""
	if typ != typePrivate {
		var err error
		if title, err = cleanTitle(ic.Title); err != nil {
			return 0, err
		}
	} else if ic.Peer <= 0 || ic.Peer == owner {
		return 0, errInvalid("an imported private chat needs the puppet user of the other side")
	}
	var chatID int64
	_, err := s.inTx(ctx, func(t *txn) error {
		var err error
		if chatID, err = s.newChatID(ctx, t.tx); err != nil {
			return err
		}
		c := &chatRow{ID: chatID, TenantID: s.cfg.TenantID, Type: typ, Title: title, CreatorID: owner,
			SyncMode: syncSmall, HistoryVisibility: visShared, DefaultPerms: defaultGroupPerms, Forum: ic.Forum && typ == typeGroup}
		if typ == typePrivate {
			c.DefaultPerms = privatePerms
		}
		if err := s.insertChat(ctx, t, c); err != nil {
			return err
		}
		if c.Forum {
			if err := t.createGeneralTopic(ctx, c, owner); err != nil {
				return err
			}
		}
		if typ == typePrivate {
			low, high := min(owner, ic.Peer), max(owner, ic.Peer)
			// A copy that was removed before is only marked deleted, and its pair row would stop the
			// new chat of the same two people: the pair is free once its chat is gone.
			if _, err := t.tx.Exec(ctx, `
				DELETE FROM private_chats p USING chats c
				WHERE p.chat_id = c.id AND c.deleted_at IS NOT NULL AND p.tenant_id = $1 AND p.user_low = $2 AND p.user_high = $3`,
				s.cfg.TenantID, low, high); err != nil {
				return fmt.Errorf("chat: free the private chat pair: %w", err)
			}
			if _, err := t.tx.Exec(ctx, `INSERT INTO private_chats (tenant_id, user_low, user_high, chat_id) VALUES ($1, $2, $3, $4)`,
				s.cfg.TenantID, low, high, chatID); err != nil {
				return fmt.Errorf("chat: create imported private chat: %w", err)
			}
			if _, err := t.tx.Exec(ctx, `INSERT INTO chat_members (chat_id, user_id, role) SELECT $1, u, 'member' FROM unnest($2::bigint[]) u`,
				chatID, []int64{low, high}); err != nil {
				return fmt.Errorf("chat: add imported private members: %w", err)
			}
			if _, err := t.tx.Exec(ctx, `UPDATE chats SET member_count = 2 WHERE id = $1`, chatID); err != nil {
				return err
			}
		} else {
			if _, err := t.tx.Exec(ctx, `INSERT INTO chat_members (chat_id, user_id, role, inviter_id) VALUES ($1, $2, 'owner', $2)`, chatID, owner); err != nil {
				return fmt.Errorf("chat: add imported owner: %w", err)
			}
			if _, err := t.tx.Exec(ctx, `UPDATE chats SET member_count = 1 WHERE id = $1`, chatID); err != nil {
				return err
			}
		}
		if _, err := t.tx.Exec(ctx, `UPDATE chats SET last_message_at = 'epoch' WHERE id = $1`, chatID); err != nil {
			return fmt.Errorf("chat: imported chat activity: %w", err)
		}
		return link(t.tx, chatID)
	})
	return chatID, err
}

// AddMember makes the puppet user a member of the chat (a person who showed
// up in the imported messages of a group or channel). It announces nothing:
// there is no one to tell. Adding a member again changes nothing.
func (it *ImportTx) AddMember(ctx context.Context, puppet int64) error {
	tag, err := it.t.tx.Exec(ctx, `
		INSERT INTO chat_members (chat_id, user_id, role, inviter_id) VALUES ($1, $2, 'member', $3)
		ON CONFLICT (chat_id, user_id) DO NOTHING`, it.c.ID, puppet, it.owner)
	if err != nil {
		return fmt.Errorf("chat: add imported member: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return nil
	}
	if _, err := it.t.tx.Exec(ctx, `UPDATE chats SET member_count = member_count + 1 WHERE id = $1`, it.c.ID); err != nil {
		return fmt.Errorf("chat: imported member count: %w", err)
	}
	it.c.MemberCount++
	return nil
}

// MessageLengthMax is the longest text, in characters, a message may have.
func (s *Service) MessageLengthMax() int { return s.cfg.MessageLengthMax }

// DeleteImportedChat deletes a chat the bridge filled, for everyone in it,
// and forgets its link. Only the owner of the import may: a chat that is not
// linked to an external account of owner is NotFound.
func (s *Service) DeleteImportedChat(ctx context.Context, owner, chatID int64) error {
	_, err := s.inTx(ctx, func(t *txn) error {
		var linked bool
		if err := t.tx.QueryRow(ctx, `
			SELECT EXISTS (SELECT 1 FROM external_chats x JOIN external_accounts a ON a.id = x.account_id
				WHERE x.chat_id = $1 AND a.owner_id = $2)`, chatID, owner).Scan(&linked); err != nil {
			return fmt.Errorf("chat: imported chat owner: %w", err)
		}
		if !linked {
			return errNotFound("chat")
		}
		// The contact names riding on the chat are the account's, not the chat's: they move to
		// another synced chat before the link goes (its rows go with it). The link is locked
		// first, so a name queued meanwhile waits and picks another chat.
		if _, err := t.tx.Exec(ctx, `SELECT 1 FROM external_chats WHERE chat_id = $1 FOR UPDATE`, chatID); err != nil {
			return fmt.Errorf("chat: lock the link of an imported chat: %w", err)
		}
		stranded, err := moveContactRenames(ctx, t.tx, chatID)
		if err != nil {
			return err
		}
		if len(stranded) > 0 {
			s.logger.Info("contact names dropped with the last synced chat of the account", "chat_id", chatID, "user_ids", stranded)
		}
		c, err := scanChat(t.tx.QueryRow(ctx, `SELECT `+chatColumns+` FROM `+chatFrom+`
			WHERE c.id = $1 AND c.tenant_id = $2 AND c.deleted_at IS NULL FOR UPDATE OF c`, chatID, s.cfg.TenantID))
		if err != nil && !isNoRows(err) {
			return fmt.Errorf("chat: load chat: %w", err)
		}
		if err == nil {
			// The pair row of a private chat stays with a deleted chat, and keeps AI from being told of
			// the other person. That is right for a chat hidden from AI; one the owner showed hides no
			// one, so its row goes with it. Hiding a chat locks it too: this sees it or comes first.
			if _, err := t.tx.Exec(ctx, `
				DELETE FROM private_chats p USING chat_members m
				WHERE p.chat_id = $1 AND m.chat_id = p.chat_id AND m.user_id = $2
					AND m.left_at IS NULL AND m.banned_at IS NULL AND NOT m.hidden_from_ai`, chatID, owner); err != nil {
				return fmt.Errorf("chat: free the private chat pair: %w", err)
			}
			if err := t.deleteChat(ctx, c, owner); err != nil {
				return err
			}
		}
		// The keys of its messages go with it: left behind, they would make a later sync of the same
		// conversation take every message for one it already has and import nothing.
		if _, err := t.tx.Exec(ctx, `DELETE FROM external_messages WHERE chat_id = $1`, chatID); err != nil {
			return fmt.Errorf("chat: forget the keys of an imported chat: %w", err)
		}
		_, err = t.tx.Exec(ctx, `DELETE FROM external_chats WHERE chat_id = $1`, chatID)
		return err
	})
	return err
}
