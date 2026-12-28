package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/bridge"
	"app.local/server/internal/bridge/feature"
	"app.local/server/internal/chat"
	"app.local/server/internal/media"
	"github.com/jackc/pgx/v5"
)

// The sender works off external_outbox for one account, in the goroutine of
// its runner: sending and handling live events never overlap, so a message
// Chat sent cannot be imported a second time as an event from the other app
// (its key is recorded before the next event is looked at). What a row sends
// is read from the message when the row is due.
//
// Per synced chat the queue is first in, first out. A row waiting for a
// retry holds back the rows behind it in the same chat; a row that failed for
// good (not allowed, too large) does not.

// sendAlbumMax is how many album items go out in one send.
const sendAlbumMax = 10

// outboxRow is a row of external_outbox.
type outboxRow struct {
	ID           int64
	ChatID       int64
	Seq          int64
	ExternalChat string
	Op           string
	RandomID     int64
	Status       string
	Attempts     int
	Due          time.Time
	// Pinned is the state wanted by a pin row.
	Pinned bool
	// Payload is the state wanted by a row of a feature whose change is more than a message number (JSON).
	Payload []byte
	// MaybeSent: an earlier call for this send may have created the message (the row went
	// 'unknown' at some point); Created is when the row was queued.
	MaybeSent bool
	Created   time.Time
}

// orderedFeatures are the features whose rows of a chat go out in the order they were
// queued: an edit must follow its send, adding a person must come before removing them.
// Every other row holds a state wanted for one object (a topic, a message's pin or
// reaction, the chat's mute), one row per object, so it does not wait for the others:
// a row the other app keeps refusing for a while holds up only its own object.
var orderedFeatures = []string{string(feature.Messages), string(feature.Members), string(feature.Invites), string(feature.Lifecycle)}

// outboxHeads returns the oldest queued row of each lane of each synced chat of the
// account, oldest first. A lane is an ordered feature of the chat, one topic (its
// creation, then its changes and pin, in order), or one object of any other feature
// (its op and seq). Naming a person in the contact list is a lane of its own per person
// across the account, although its row is of the members feature and rides on a chat: two
// chats never send names of one person at the same time.
func (d *db) outboxHeads(ctx context.Context, accountID int64) ([]*outboxRow, error) {
	rows, err := d.pool.Query(ctx, `
		SELECT id, chat_id, seq, external_chat_id, op, random_id, status, attempts, next_attempt_at, pinned, payload, maybe_sent, created_at FROM (
			SELECT DISTINCT ON (chat_lane, lane) * FROM (
				SELECT o.*, CASE WHEN o.op = $3 THEN '' ELSE o.external_chat_id END AS chat_lane, CASE WHEN o.op = $3 THEN o.op || ':' || o.seq WHEN o.feature = ANY($2) THEN o.feature WHEN o.op IN ('create_topic', 'set_topic', 'pin_topic') THEN 'topic:' || o.seq ELSE o.op || ':' || o.seq END AS lane
				FROM external_outbox o WHERE o.account_id = $1 AND o.status IN ('pending', 'sending')
			) q ORDER BY chat_lane, lane, id
		) h ORDER BY id`, accountID, orderedFeatures, chat.OpContactRename)
	if err != nil {
		return nil, fmt.Errorf("bridge: outbox heads: %w", err)
	}
	return pgx.CollectRows(rows, scanOutbox)
}

// waitForSend leaves a row of a message pending when the message is not in the other
// app yet because its own send is still queued (the send and the row are in different
// lanes); the row then goes once the message is there. It reports whether it did; a
// message that is not going out at all is not waited for.
func (r *runner) waitForSend(ctx context.Context, h *outboxRow) (bool, error) {
	var queued bool
	if err := r.e.db.pool.QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM external_outbox WHERE chat_id = $1 AND seq = $2 AND op = 'send' AND status IN ('pending', 'sending'))`,
		h.ChatID, h.Seq).Scan(&queued); err != nil {
		return false, fmt.Errorf("bridge: send queued: %w", err)
	}
	if !queued {
		return false, nil
	}
	return true, r.e.db.setOutbox(ctx, []int64{h.ID}, "pending", "", time.Now().Add(r.e.cfg.BackoffMin))
}

// outboxFollowing returns the queued sends of a chat after row id, oldest first.
func (d *db) outboxFollowing(ctx context.Context, accountID int64, externalChat string, afterID int64) ([]*outboxRow, error) {
	rows, err := d.pool.Query(ctx, `
		SELECT id, chat_id, seq, external_chat_id, op, random_id, status, attempts, next_attempt_at, pinned, payload, maybe_sent, created_at FROM external_outbox
		WHERE account_id = $1 AND external_chat_id = $2 AND id > $3 AND op = 'send' AND status IN ('pending', 'sending')
		ORDER BY id LIMIT $4`, accountID, externalChat, afterID, sendAlbumMax)
	if err != nil {
		return nil, fmt.Errorf("bridge: outbox following: %w", err)
	}
	return pgx.CollectRows(rows, scanOutbox)
}

func scanOutbox(r pgx.CollectableRow) (*outboxRow, error) {
	var o outboxRow
	err := r.Scan(&o.ID, &o.ChatID, &o.Seq, &o.ExternalChat, &o.Op, &o.RandomID, &o.Status, &o.Attempts, &o.Due, &o.Pinned, &o.Payload, &o.MaybeSent, &o.Created)
	return &o, err
}

func shortError(msg string) string {
	msg = strings.ToValidUTF8(msg, "")
	if len(msg) > 400 {
		msg = msg[:400]
	}
	return msg
}

// setOutbox moves rows to status; due, when set, is when a pending row may
// be tried again. A row moved to 'unknown' is marked maybe_sent for good.
//
// A row is only marked sent while it is the call in flight ('sending'). Chat queues a state
// (the name of a topic, closed, pin, mute) by overwriting the row of the same kind and putting
// it back to 'pending' with the newer payload; if that happens while the older payload is on
// its way, marking the row sent would drop the newer one without it ever reaching the other
// app. A row put back to pending stays so and goes out again.
func (d *db) setOutbox(ctx context.Context, ids []int64, status, lastError string, due time.Time) error {
	if due.IsZero() {
		due = time.Now()
	}
	_, err := d.pool.Exec(ctx, `
		UPDATE external_outbox SET status = $2, last_error = $3, next_attempt_at = $4, updated_at = now(),
			maybe_sent = maybe_sent OR $2::text = 'unknown'
		WHERE id = ANY($1) AND NOT ($2::text = 'sent' AND status = 'pending')`,
		ids, status, shortError(lastError), due)
	if err != nil {
		return fmt.Errorf("bridge: update outbox: %w", err)
	}
	return nil
}

// startSending marks rows as in flight and counts the attempt, before the
// call: a crash during it leaves them 'sending', to be repeated with the same
// random_id.
func (d *db) startSending(ctx context.Context, ids []int64) error {
	_, err := d.pool.Exec(ctx, `UPDATE external_outbox SET status = 'sending', attempts = attempts + 1, updated_at = now() WHERE id = ANY($1)`, ids)
	if err != nil {
		return fmt.Errorf("bridge: mark sending: %w", err)
	}
	return nil
}

// startSendingState is startSending for a row that carries a state (payload, pinned) and
// hands back the state as it is now: Chat overwrites such a row in place when the owner changes
// the same thing again, possibly after the row was read and before it is claimed here, and
// the state read earlier would then be sent instead of the newer one.
func (d *db) startSendingState(ctx context.Context, h *outboxRow) error {
	err := d.pool.QueryRow(ctx, `
		UPDATE external_outbox SET status = 'sending', attempts = attempts + 1, updated_at = now()
		WHERE id = $1 RETURNING payload, pinned`, h.ID).Scan(&h.Payload, &h.Pinned)
	if err != nil {
		return fmt.Errorf("bridge: mark sending: %w", err)
	}
	return nil
}

// forgetStale turns sends that have been in flight too long to repeat on
// their own into 'unknown': they may or may not have gone out, and the user
// decides whether to send them again.
func (d *db) forgetStale(ctx context.Context, accountID int64, after time.Duration) error {
	_, err := d.pool.Exec(ctx, `
		UPDATE external_outbox SET status = 'unknown', last_error = 'unclear whether it was sent', maybe_sent = true, updated_at = now()
		WHERE account_id = $1 AND op = 'send' AND status = 'sending' AND updated_at < now() - make_interval(secs => $2)`,
		accountID, after.Seconds())
	if err != nil {
		return fmt.Errorf("bridge: stale sends: %w", err)
	}
	return nil
}

// externalOf is the key the other app gives a message of Chat, if it has one.
func externalOf(ctx context.Context, q querier, chatID, seq int64) (*messageKey, error) {
	var k messageKey
	err := q.QueryRow(ctx, `SELECT account_id, external_chat_id, external_msg_id FROM external_messages WHERE chat_id = $1 AND seq = $2`, chatID, seq).
		Scan(&k.account, &k.chat, &k.msg)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("bridge: external key: %w", err)
	}
	return &k, nil
}

// lastTalked is the date of the newest message of a conversation that came from
// or went to the other app; zero when there is none.
func lastTalked(ctx context.Context, q querier, accountID int64, externalChat string, chatID int64) (time.Time, error) {
	var at time.Time
	err := q.QueryRow(ctx, `SELECT m.date FROM external_messages x
		JOIN messages m ON m.chat_id = x.chat_id AND m.seq = x.seq
		WHERE x.chat_id = $1 AND x.account_id = $2 AND x.external_chat_id = $3
		ORDER BY x.seq DESC LIMIT 1`, chatID, accountID, externalChat).Scan(&at)
	if errors.Is(err, pgx.ErrNoRows) {
		return time.Time{}, nil
	}
	if err != nil {
		return time.Time{}, fmt.Errorf("bridge: last message with the other app: %w", err)
	}
	return at, nil
}

// participantOf maps a Chat user back to the person of the other app, for
// mentions.
func participantOf(ctx context.Context, q querier, accountID, userID int64) (string, bool) {
	var id string
	err := q.QueryRow(ctx, `SELECT external_user_id FROM external_users WHERE account_id = $1 AND user_id = $2`, accountID, userID).Scan(&id)
	return id, err == nil
}

// outEntityKinds is entityTypes the other way. A kind not listed (Chat's own
// @username mention, anything new) is dropped: the text stays, its styling
// is lost.
var outEntityKinds = func() map[appv1.EntityType]string {
	m := make(map[appv1.EntityType]string, len(entityTypes))
	for kind, t := range entityTypes {
		m[t] = kind
	}
	return m
}()

// outContent turns the text and entities of Chat into what an adapter sends.
func outContent(ctx context.Context, q querier, accountID int64, text string, ents []*appv1.MessageEntity) (string, []bridge.Entity) {
	var out []bridge.Entity
	for _, e := range ents {
		kind, ok := outEntityKinds[e.GetType()]
		if !ok {
			continue
		}
		be := bridge.Entity{Kind: kind, Offset: int(e.GetOffset()), Length: int(e.GetLength()), URL: e.GetUrl(), Language: e.GetLanguage()}
		if e.GetType() == appv1.EntityType_ENTITY_TYPE_MENTION_NAME {
			id, known := participantOf(ctx, q, accountID, e.GetUserId())
			if !known {
				continue
			}
			be.Mention = id
		}
		out = append(out, be)
	}
	return text, out
}

// sendDue works through what is due in the outbox of the account.
func (r *runner) sendDue(ctx context.Context) error {
	cfg := r.e.cfg
	if err := r.e.db.forgetStale(ctx, r.account.ID, cfg.SendRetryWindow); err != nil {
		return err
	}
	if time.Now().Before(r.pause) {
		return nil
	}
	heads, err := r.e.db.outboxHeads(ctx, r.account.ID)
	if err != nil {
		return err
	}
	worked := 0
	for _, h := range heads {
		if h.Status == "pending" && h.Due.After(time.Now()) {
			continue
		}
		if worked >= cfg.SendBatch || time.Now().Before(r.pause) {
			break
		}
		if wait := time.Until(r.nextSend); wait > 0 {
			if err := sleep(ctx, wait); err != nil {
				return err
			}
		}
		if err := r.sendRow(ctx, h); err != nil {
			return err
		}
		r.nextSend = time.Now().Add(cfg.SendGap)
		worked++
	}
	return nil
}

// sendRow sends one queued row (an album takes the rows of its items along).
// It returns an error only when the whole run must stop; a failure of one
// message is recorded on its row.
func (r *runner) sendRow(ctx context.Context, h *outboxRow) error {
	owner, run := opHandler(h.Op)
	if owner == nil {
		return r.e.db.setOutbox(ctx, []int64{h.ID}, "failed", "unknown operation", time.Time{})
	}
	if owner.accountWide {
		return run(r, ctx, h)
	}
	// A feature switched off for the chat after the row was queued: nothing goes.
	dir, err := r.e.db.featureDirection(ctx, r.account.ID, h.ExternalChat, owner.feature)
	if err != nil {
		return err
	}
	if !dir.Sends() {
		return r.e.db.setOutbox(ctx, []int64{h.ID}, "cancelled", "", time.Time{})
	}
	return run(r, ctx, h)
}

// settleCall records the outcome of a call to the other app on rows and
// returns nil when the run goes on.
func (r *runner) settleCall(ctx context.Context, rows []*outboxRow, err error) error {
	ids := make([]int64, len(rows))
	attempts := 0
	for i, row := range rows {
		ids[i] = row.ID
		attempts = max(attempts, row.Attempts)
	}
	attempts++ // startSending counted this call after the rows were read
	var limit *bridge.RateLimitError
	switch {
	case ctx.Err() != nil:
		return ctx.Err()
	case errors.Is(err, bridge.ErrSessionRevoked):
		_ = r.e.db.setOutbox(ctx, ids, "pending", "", time.Time{})
		return err
	case errors.As(err, &limit):
		r.pause = time.Now().Add(limit.RetryAfter)
		return r.e.db.setOutbox(ctx, ids, "pending", err.Error(), r.pause)
	case errors.Is(err, bridge.ErrNotAllowed), errors.Is(err, bridge.ErrEditExpired), errors.Is(err, bridge.ErrTooLarge):
		return r.e.db.setOutbox(ctx, ids, "failed", err.Error(), time.Time{})
	case retryUnsafe(r.adapter):
		// The call reached an adapter that cannot be retried blindly and failed for a reason
		// that does not say nothing went out: sending it again on its own could post it twice
		// from the owner's account, so the owner decides (retry by hand).
		return r.e.db.setOutbox(ctx, ids, "unknown", err.Error(), time.Time{})
	case attempts >= r.e.cfg.SendAttempts:
		return r.e.db.setOutbox(ctx, ids, "failed", fmt.Sprintf("gave up after %d attempts: %v", attempts, err), time.Time{})
	}
	wait := min(r.e.cfg.BackoffMin<<min(attempts, 16), r.e.cfg.BackoffMax)
	r.logger.Warn("sending to the other app failed; trying again", "attempt", attempts, "wait", wait, "err", err)
	return r.e.db.setOutbox(ctx, ids, "pending", err.Error(), time.Now().Add(wait))
}

// doSend sends the message of h, or the album it starts.
func (r *runner) doSend(ctx context.Context, sender bridge.Sender, h *outboxRow) error {
	db := r.e.db
	first, err := r.e.chat.OutboundMessage(ctx, h.ChatID, h.Seq)
	if err != nil {
		return err
	}
	if first == nil || first.Deleted {
		return db.setOutbox(ctx, []int64{h.ID}, "cancelled", "", time.Time{})
	}
	if first.TopicID != 0 {
		if waiting, err := r.waitForTopic(ctx, h, first.TopicID); err != nil || waiting {
			return err
		}
	}
	rows, outs := []*outboxRow{h}, []*chat.Outbound{first}
	if first.GroupedID != 0 {
		next, err := db.outboxFollowing(ctx, r.account.ID, h.ExternalChat, h.ID)
		if err != nil {
			return err
		}
		for _, n := range next {
			o, err := r.e.chat.OutboundMessage(ctx, n.ChatID, n.Seq)
			if err != nil {
				return err
			}
			if o == nil || o.Deleted || o.GroupedID != first.GroupedID || n.ChatID != h.ChatID {
				break
			}
			rows, outs = append(rows, n), append(outs, o)
		}
	}
	ids := make([]int64, len(rows))
	for i, row := range rows {
		ids[i] = row.ID
	}
	var ref bridge.SentRef
	if fwd, ok := r.adapter.(bridge.Forwarder); ok {
		fromConv, fromIDs, native, err := r.forwardSource(ctx, rows)
		if err != nil {
			return err
		}
		if native {
			topic, err := r.outTopic(ctx, h, first.TopicID)
			if err != nil {
				return db.setOutbox(ctx, ids, "failed", err.Error(), time.Time{})
			}
			if err := db.startSending(ctx, ids); err != nil {
				return err
			}
			if ref, err = fwd.ForwardMessages(ctx, r.acct, fromConv, fromIDs, h.ExternalChat, topic, h.RandomID); err != nil {
				return r.settleCall(ctx, rows, err)
			}
			return r.recordSent(ctx, h, rows, ids, ref)
		}
	}
	msg, err := r.buildOut(ctx, h, outs)
	if err != nil {
		return db.setOutbox(ctx, ids, "failed", err.Error(), time.Time{})
	}
	// An app that takes no votes takes no polls either: its Sender knows only text and files.
	if _, ok := r.adapter.(bridge.PollWriter); msg.Poll != nil && !ok {
		return db.setOutbox(ctx, ids, "failed", "polls_unsupported: this app cannot take polls from Chat", time.Time{})
	}
	if err := db.startSending(ctx, ids); err != nil {
		return err
	}
	if ref, err = sender.SendMessage(ctx, r.acct, msg); err != nil {
		return r.settleCall(ctx, rows, err)
	}
	return r.recordSent(ctx, h, rows, ids, ref)
}

// recordSent keys the messages Chat sent with the ids the other app gave them.
func (r *runner) recordSent(ctx context.Context, h *outboxRow, rows []*outboxRow, ids []int64, ref bridge.SentRef) error {
	db := r.e.db
	if len(ref.IDs) != len(rows) {
		r.logger.Warn("the other app answered with another number of messages than were sent", "sent", len(rows), "answered", len(ref.IDs))
	}
	return pgx.BeginFunc(ctx, db.pool, func(tx pgx.Tx) error {
		for i, row := range rows {
			if i < len(ref.IDs) {
				err := insertMessage(ctx, tx, messageKey{r.account.ID, h.ExternalChat, ref.IDs[i]}, row.ChatID, row.Seq, 0, "")
				if errors.Is(err, errMessageKeyTaken) {
					// The message is out in the other app already: failing the row would send it again.
					// Chat's copy stays without a key, which the log tells.
					r.logger.Warn("a sent message's key is recorded for another Chat message", "err", err)
					err = nil
				}
				if err != nil {
					return err
				}
				if err := keepPollRef(ctx, tx, row.ChatID, row.Seq, ref.PollRef); err != nil {
					return err
				}
			}
		}
		_, err := tx.Exec(ctx, `UPDATE external_outbox SET status = 'sent', last_error = '', updated_at = now() WHERE id = ANY($1)`, ids)
		return err
	})
}

// buildOut makes the OutMessage of one message or the items of an album.
func (r *runner) buildOut(ctx context.Context, h *outboxRow, outs []*chat.Outbound) (bridge.OutMessage, error) {
	first := outs[0]
	text, ents := outContent(ctx, r.e.db.pool, r.account.ID, first.Text, first.Entities)
	msg := bridge.OutMessage{Conversation: h.ExternalChat, Text: text, Entities: ents, RandomID: h.RandomID}
	if h.MaybeSent {
		// The owner retried a send whose earlier call may have gone out; that call came after
		// the row was queued.
		msg.RetrySince = h.Created
	}
	talked, err := lastTalked(ctx, r.e.db.pool, r.account.ID, h.ExternalChat, h.ChatID)
	if err != nil {
		return msg, err
	}
	msg.LastTalked = talked
	if first.ReplyToSeq > 0 {
		k, err := externalOf(ctx, r.e.db.pool, h.ChatID, first.ReplyToSeq)
		if err != nil {
			return msg, err
		}
		// A message answered that never reached the other app is sent as a
		// plain message rather than not at all.
		if k != nil && k.chat == h.ExternalChat {
			msg.ReplyTo = k.msg
			if q := first.ReplyQuote; q != nil {
				quoted, styles := outContent(ctx, r.e.db.pool, r.account.ID, q.GetText(), q.GetEntities())
				msg.Quote = &bridge.Quote{Text: quoted, Offset: int(q.GetOffset()), Entities: styles}
			}
		}
	}
	// In a forum the message goes into the topic it was written in.
	topic, err := r.outTopic(ctx, h, first.TopicID)
	if err != nil {
		return msg, err
	}
	msg.Topic = topic
	if p := first.Poll; p != nil {
		msg.Text, msg.Entities = "", nil
		msg.Poll = &bridge.OutPoll{Question: p.GetQuestion(), Options: p.GetOptions(), Multiple: p.GetMultiple(),
			Public: p.GetPublicVoters(), Quiz: p.GetQuiz(), Correct: intsOf(p.GetCorrect()), Explanation: p.GetExplanation()}
		return msg, nil
	}
	var fileIDs []string
	var withFile []*chat.Outbound
	for _, o := range outs {
		if o.FileID != "" {
			fileIDs = append(fileIDs, o.FileID)
			withFile = append(withFile, o)
		}
	}
	if len(fileIDs) == 0 {
		return msg, nil
	}
	if r.e.mediaSvc == nil {
		return msg, errors.New("files_unavailable: this server does not store files")
	}
	files, err := media.LoadFiles(ctx, r.e.db.pool, r.e.cfg.TenantID, fileIDs)
	if err != nil {
		return msg, fmt.Errorf("files_unavailable: %w", err)
	}
	for i, id := range fileIDs {
		f := files[id]
		if f == nil {
			return msg, errors.New("files_unavailable: a file of the message is gone")
		}
		// Any item of an album may carry text, not only the first.
		var caption string
		var captionEnts []bridge.Entity
		if o := withFile[i]; o != first {
			caption, captionEnts = outContent(ctx, r.e.db.pool, r.account.ID, o.Text, o.Entities)
		}
		msg.Media = append(msg.Media, bridge.OutMedia{
			Caption: caption, Entities: captionEnts,
			Kind: outMediaKind(f.Kind), MimeType: f.MIME, Name: f.Name, Size: f.Size, Width: int(f.Width), Height: int(f.Height),
			Duration: time.Duration(f.DurationMS) * time.Millisecond,
			Open:     func() (io.ReadCloser, error) { return r.e.mediaSvc.ReadOriginal(ctx, f) },
		})
	}
	msg.Sticker = outSticker(first.Sticker, len(msg.Media))
	return msg, nil
}

// outSticker is the pack sticker a message of one picture stands for, or nil.
func outSticker(st *appv1.StickerRef, files int) *bridge.OutSticker {
	if st == nil || st.GetSetName() == "" || files != 1 {
		return nil
	}
	return &bridge.OutSticker{SetName: st.GetSetName(), DocumentID: st.GetDocumentId(), Position: int(st.GetPosition()), Emoji: st.GetEmoji()}
}

// outMediaKind names a stored file's kind the way an adapter's Media does.
func outMediaKind(k appv1.MediaKind) string {
	switch k {
	case appv1.MediaKind_MEDIA_KIND_PHOTO:
		return "photo"
	case appv1.MediaKind_MEDIA_KIND_VIDEO:
		return "video"
	case appv1.MediaKind_MEDIA_KIND_AUDIO:
		return "audio"
	case appv1.MediaKind_MEDIA_KIND_VOICE:
		return "voice"
	default:
		return "document"
	}
}

// doEdit sends the current text of a message that has already gone out.
func (r *runner) doEdit(ctx context.Context, sender bridge.Sender, h *outboxRow) error {
	db := r.e.db
	o, err := r.e.chat.OutboundMessage(ctx, h.ChatID, h.Seq)
	if err != nil {
		return err
	}
	k, err := externalOf(ctx, db.pool, h.ChatID, h.Seq)
	if err != nil {
		return err
	}
	if o == nil || o.Deleted || k == nil {
		return db.setOutbox(ctx, []int64{h.ID}, "cancelled", "", time.Time{})
	}
	text, ents := outContent(ctx, db.pool, r.account.ID, o.Text, o.Entities)
	if err := db.startSending(ctx, []int64{h.ID}); err != nil {
		return err
	}
	if err := sender.EditMessage(ctx, r.acct, bridge.EditRequest{Conversation: k.chat, ID: k.msg, Text: text, Entities: ents}); err != nil {
		return r.settleCall(ctx, []*outboxRow{h}, err)
	}
	return db.setOutbox(ctx, []int64{h.ID}, "sent", "", time.Time{})
}

// doDelete deletes, in the other app, a message deleted in Chat.
func (r *runner) doDelete(ctx context.Context, sender bridge.Sender, h *outboxRow) error {
	db := r.e.db
	k, err := externalOf(ctx, db.pool, h.ChatID, h.Seq)
	if err != nil {
		return err
	}
	if k == nil {
		return db.setOutbox(ctx, []int64{h.ID}, "cancelled", "", time.Time{})
	}
	if err := db.startSending(ctx, []int64{h.ID}); err != nil {
		return err
	}
	if err := sender.DeleteMessages(ctx, r.acct, bridge.Delete{Conversation: k.chat, IDs: []string{k.msg}}); err != nil {
		return r.settleCall(ctx, []*outboxRow{h}, err)
	}
	return db.setOutbox(ctx, []int64{h.ID}, "sent", "", time.Time{})
}

// outTopic is the topic of the other app a message of Chat's topic goes into; empty
// outside a forum.
func (r *runner) outTopic(ctx context.Context, h *outboxRow, topicID int64) (string, error) {
	if topicID == 0 {
		return "", nil
	}
	ext, ok, err := externalTopic(ctx, r.e.db.pool, r.account.ID, h.ExternalChat, topicID)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", errors.New("topic_unmapped: the topic of this message is not known in the other app")
	}
	return ext, nil
}

// forwardSource tells whether rows are a forward the other app can make natively:
// every row names the message it forwards, and all of them are messages the account
// has in one conversation of the app. It returns that conversation and the ids.
func (r *runner) forwardSource(ctx context.Context, rows []*outboxRow) (string, []string, bool, error) {
	var conv string
	ids := make([]string, 0, len(rows))
	for _, row := range rows {
		var p struct {
			FromChat int64 `json:"from_chat"`
			FromSeq  int64 `json:"from_seq"`
		}
		if len(row.Payload) == 0 || json.Unmarshal(row.Payload, &p) != nil || p.FromChat == 0 {
			return "", nil, false, nil
		}
		k, err := externalOf(ctx, r.e.db.pool, p.FromChat, p.FromSeq)
		if err != nil {
			return "", nil, false, err
		}
		if k == nil || k.account != r.account.ID || (conv != "" && k.chat != conv) {
			return "", nil, false, nil
		}
		conv = k.chat
		ids = append(ids, k.msg)
	}
	return conv, ids, conv != "", nil
}

// retryUnsafe reports whether a call to adapter that may have gone out must not be
// repeated on its own (bridge.RetryUnsafe).
func retryUnsafe(adapter bridge.Adapter) bool {
	_, ok := adapter.(bridge.RetryUnsafe)
	return ok
}

// interruptedToUnknown turns every row of an account left in flight ('sending') by a
// run that stopped into 'unknown', instead of repeating it on its own.
func (d *db) interruptedToUnknown(ctx context.Context, accountID int64) error {
	if _, err := d.pool.Exec(ctx, `
		UPDATE external_outbox SET status = 'unknown', last_error = 'unclear whether it was sent', maybe_sent = true, updated_at = now()
		WHERE account_id = $1 AND status = 'sending'`, accountID); err != nil {
		return fmt.Errorf("bridge: interrupted sends: %w", err)
	}
	return nil
}
