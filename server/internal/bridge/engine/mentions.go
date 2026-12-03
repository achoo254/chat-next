package engine

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"app.local/server/internal/bridge"
	"app.local/server/internal/bridge/feature"
	"app.local/server/internal/chat"
	"github.com/jackc/pgx/v5"
)

// Mentions of the owner follow the other app (Telegram): a message that mentions them
// stays unread until they see it, there or in Chat. Imported messages carry the app's
// word (ownerMention); the dialog poll watches the app's count and Chat's and, when one
// moves, takes the list of unread ones from the app (syncMentions); seeing one in
// Chat queues "read_mention", which tells the app (doReadMention).

// ensureMentioned makes the people a message mentions known to mapContent (r.puppets), so
// their mentions point at them: someone who has not written since Chat started, or never,
// is otherwise unknown and the mention is dropped. ensurePuppet adds a person not in Chat
// yet and never renames one there from a mention (Mentioned come NameUnknown or not, as
// the adapter says). A mention of someone the adapter did not send along is looked up in
// Chat: the owner, or a puppet of the account. Someone Chat never met stays text.
func (r *runner) ensureMentioned(ctx context.Context, m bridge.Message) error {
	for _, p := range m.Mentioned {
		if p.ID == "" {
			continue
		}
		if _, ok := r.puppets[p.ID]; ok {
			continue
		}
		id, err := r.e.db.ensurePuppet(ctx, r.account, p)
		if err != nil {
			return err
		}
		r.puppets[p.ID] = id
	}
	for _, e := range m.Entities {
		if e.Kind != mentionKind || e.Mention == "" {
			continue
		}
		if _, ok := r.puppets[e.Mention]; ok {
			continue
		}
		id, ok, err := r.knownPerson(ctx, e.Mention)
		if err != nil {
			return err
		}
		if ok {
			r.puppets[e.Mention] = id
		}
	}
	return nil
}

// knownPerson is the Chat user already standing for a person of the account's app:
// the owner (whose id there is the account's), or a puppet that is not deleted.
func (r *runner) knownPerson(ctx context.Context, participantID string) (int64, bool, error) {
	if participantID == r.account.Ref {
		return r.account.OwnerID, true, nil
	}
	var id int64
	err := r.e.db.pool.QueryRow(ctx, `
		SELECT x.user_id FROM external_users x JOIN users u ON u.id = x.user_id
		WHERE x.account_id = $1 AND x.external_user_id = $2 AND u.deleted_at IS NULL`, r.account.ID, participantID).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, fmt.Errorf("bridge: find mentioned person: %w", err)
	}
	return id, true, nil
}

// addMentioned makes the people m mentions members of the chat, for a new message or an
// edit: Chat keeps a mention only of a member. The owner is one already.
func (r *runner) addMentioned(ctx context.Context, it *chat.ImportTx, m bridge.Message) error {
	for _, pid := range mentionedIDs(m) {
		if id, ok := r.puppets[pid]; ok && id != r.account.OwnerID {
			if err := it.AddMember(ctx, id); err != nil {
				return err
			}
		}
	}
	return nil
}

// mentionedIDs are the people a message mentions: those the adapter sent along and
// those its mention entities point at, each once.
func mentionedIDs(m bridge.Message) []string {
	var out []string
	add := func(id string) {
		if id != "" && !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	for _, p := range m.Mentioned {
		add(p.ID)
	}
	for _, e := range m.Entities {
		if e.Kind == mentionKind {
			add(e.Mention)
		}
	}
	return out
}

// ownerMention is the chat side of the app's word on a message.
func ownerMention(m bridge.Mention) chat.MentionState {
	switch m {
	case bridge.MentionNone:
		return chat.MentionNone
	case bridge.MentionUnread:
		return chat.MentionUnread
	case bridge.MentionRead:
		return chat.MentionRead
	default:
		return chat.MentionUnknown
	}
}

// mentionCounts is the pair of counts a chat's mentions were last made to match at:
// the app's and Chat's. While both stay the same there is nothing to ask the app.
type mentionCounts struct{ app, chat int }

// syncMentions makes the owner's unread mentions of a chat the ones the app has, when the
// app's count (from the dialog poll) or Chat's moved since they last matched. Nothing is
// done while Chat has a "seen" waiting to go out, which the app does not count yet.
func (r *runner) syncMentions(ctx context.Context, l *chatLink, st bridge.DialogState) error {
	reader, ok := r.adapter.(bridge.MentionReader)
	if !ok || !st.MentionsKnown {
		return nil
	}
	dir, err := r.e.db.featureDirection(ctx, r.account.ID, l.ExternalChat, feature.Read)
	if err != nil || !dir.Receives() {
		return err
	}
	// A chat that does not tell the other app keeps what the owner saw in Chat.
	keepRead := !dir.Sends()
	if pending, err := pendingOp(ctx, r.e.db.pool, l.ChatID, "read_mention"); err != nil || pending {
		return err
	}
	var have int
	if err := r.withLink(ctx, l, func(it *chat.ImportTx) error {
		n, err := it.UnreadOwnerMentions(ctx)
		have = n
		return err
	}); err != nil {
		return err
	}
	now := mentionCounts{app: st.UnreadMentions, chat: have}
	// The same counts can hide different messages (one seen here, another there), so the
	// list is asked for whenever either count moved since the chat last matched.
	if r.mentionsAt[l.ExternalChat] == now {
		return nil
	}
	ids, err := retryRateLimit(ctx, func() ([]string, error) { return reader.UnreadMentions(ctx, r.acct, l.ExternalChat) })
	if err != nil {
		return err
	}
	var seqs []int64
	for _, id := range ids {
		m, err := lookupMessage(ctx, r.e.db.pool, r.account.ID, l.ExternalChat, id)
		if err != nil {
			return err
		}
		if m != nil {
			seqs = append(seqs, m.Seq) // older than the imported history: Chat cannot show it
		}
	}
	// The owner may have seen one in Chat while the list was asked for: the list is then
	// older than Chat, and this round is skipped (the next one asks again).
	stale := false
	if err := r.withLink(ctx, l, func(it *chat.ImportTx) error {
		if pending, err := pendingOp(ctx, it.Tx(), l.ChatID, "read_mention"); err != nil || pending {
			stale = pending
			return err
		}
		if n, err := it.UnreadOwnerMentions(ctx); err != nil || n != have {
			stale = n != have
			return err
		}
		if _, err := it.SetOwnerMentions(ctx, seqs, keepRead); err != nil {
			return err
		}
		n, err := it.UnreadOwnerMentions(ctx)
		now.chat = n
		return err
	}); err != nil || stale {
		return err
	}
	r.mentionsAt[l.ExternalChat] = now
	return nil
}

// onContentsSeen answers the owner seeing messages on another device, which reads the
// mentions of them there: the chats they are in sync their unread mentions at once, not at
// the next dialog poll, so a mention read there leaves Chat's "@" as soon as the message
// came in. A conversation the app does not name is found from the message ids.
func (r *runner) onContentsSeen(ctx context.Context, s bridge.ContentsSeen) (bool, error) {
	reader, ok := r.adapter.(bridge.DialogReader)
	if !ok || len(s.IDs) == 0 {
		return false, nil
	}
	convs := []string{s.Conversation}
	if s.Conversation == "" {
		rows, err := r.e.db.pool.Query(ctx, `
			SELECT DISTINCT external_chat_id FROM external_messages WHERE account_id = $1 AND external_msg_id = ANY($2)`,
			r.account.ID, s.IDs)
		if err != nil {
			return false, fmt.Errorf("bridge: chats of seen messages: %w", err)
		}
		if convs, err = pgx.CollectRows(rows, pgx.RowTo[string]); err != nil {
			return false, fmt.Errorf("bridge: chats of seen messages: %w", err)
		}
	}
	var linked []string
	for _, conv := range convs {
		if l := r.links[conv]; l != nil && l.BackfillDone && !r.stillRefused("dialogs", conv) {
			linked = append(linked, conv)
		}
	}
	return false, r.eachDialogState(ctx, reader, linked, func(conv string, st bridge.DialogState) error {
		return r.syncMentions(ctx, r.links[conv], st)
	})
}

// doReadMention tells the app the owner saw a message that mentions them.
func (r *runner) doReadMention(ctx context.Context, h *outboxRow) error {
	db := r.e.db
	w, ok := r.adapter.(bridge.MentionReader)
	if !ok {
		return db.setOutbox(ctx, []int64{h.ID}, "cancelled", "", time.Time{})
	}
	if err := db.startSendingState(ctx, h); err != nil {
		return err
	}
	var id string
	err := db.pool.QueryRow(ctx, `
		SELECT external_msg_id FROM external_messages WHERE account_id = $1 AND external_chat_id = $2 AND seq = $3`,
		r.account.ID, h.ExternalChat, h.Seq).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return db.setOutbox(ctx, []int64{h.ID}, "cancelled", "", time.Time{})
	}
	if err != nil {
		return fmt.Errorf("bridge: message seen: %w", err)
	}
	if err := w.ReadMentions(ctx, r.acct, h.ExternalChat, []string{id}); err != nil {
		return r.settleCall(ctx, []*outboxRow{h}, err)
	}
	return db.setOutbox(ctx, []int64{h.ID}, "sent", "", time.Time{})
}
