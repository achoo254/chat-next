package replyassist

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"
	"unicode/utf8"

	appv1 "app.local/server/gen/app/v1"
	"github.com/jackc/pgx/v5"
	"google.golang.org/protobuf/proto"
)

// Which messages a run reads. The server decides, and tells the machine, so
// that the people a run may name are those of the messages it really reads.
const (
	// windowMessages are the newest messages every run reads. A machine that
	// does not know the spans of a run reads only these.
	windowMessages = 60
	// contextMessages are read again before the new ones.
	contextMessages = 20
	// maxRunMessages and maxRunChars bound what a run reads past its window.
	maxRunMessages = 400
	maxRunChars    = 120_000
	// messageChars is what the machine keeps of a text, messageOverhead
	// what it writes around one (its seq, time and sender).
	messageChars    = 1500
	messageOverhead = 100
	// maxUnreadCounted bounds the unread messages counted for the card.
	maxUnreadCounted = 1001
)

// unread are the messages after After and before Before that the analyses
// have not all read; the zero value is none. It is one span: where a later
// one is left too, it also takes in what was read between them, and never
// leaves out a message that was not.
type unread struct{ After, Before int64 }

func (u unread) any() bool { return u.Before > u.After+1 }

// readState is how far the stored analyses of a chat read.
type readState struct {
	// Through is the newest message read (0 for no analysis).
	Through int64
	Unread  unread
}

// loadReadState is that of the newest analysis, as latestAnalysis picks it.
func loadReadState(ctx context.Context, q querier, owner, chatID int64) (readState, error) {
	var r readState
	err := q.QueryRow(ctx, `
		SELECT through_seq, unread_after_seq, unread_before_seq FROM chat_reply_analyses
		WHERE owner_id = $1 AND chat_id = $2 ORDER BY through_seq DESC, id DESC LIMIT 1`,
		owner, chatID).Scan(&r.Through, &r.Unread.After, &r.Unread.Before)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return r, fmt.Errorf("replyassist: how far the analyses read: %w", err)
	}
	return r, nil
}

// readMessage is a message a run reads.
type readMessage struct {
	Seq, From int64
	// Text is "" for a message deleted for everyone.
	Text    string
	Deleted bool
}

func (m readMessage) chars() int {
	return min(utf8.RuneCountInString(m.Text), messageChars) + messageOverhead
}

// reading is what a run reads, and what is left unread after it.
type reading struct {
	// Messages are those read, newest first.
	Messages []readMessage
	// Spans cover Messages and no other message, oldest first.
	Spans []*appv1.MessageSpan
	// Left is unread once the run is done.
	Left unread
}

// planReading decides what a run of c reads: its window, every message
// after state.Through with a few before them, then, with what room is left,
// on into what was left unread, newest first. Where the new ones do not fit,
// the oldest of them are left unread. A chat without an analysis has only
// its window read, and nothing before it is new. spans: the machine reads
// them; another one reads its window only.
func (s *Service) planReading(ctx context.Context, q querier, owner int64, c chatInfo, state readState, spans bool) (reading, error) {
	limit := windowMessages
	if spans {
		limit = maxRunMessages
	}
	var r reading
	recent, err := messagesForAI(ctx, q, owner, c, 0, c.LastSeq+1, limit+1)
	if err != nil {
		return r, err
	}
	chars, before := 0, 0
	kept := len(recent)
	for i, m := range recent {
		isNew := state.Through > 0 && m.Seq > state.Through
		asContext := state.Through > 0 && !isNew && before < contextMessages
		inWindow := i < windowMessages
		if i == limit || !inWindow && (!isNew && !asContext || chars+m.chars() > maxRunChars) {
			kept = i
			break
		}
		chars += m.chars()
		if !isNew {
			before++
		}
	}
	r.Messages = recent[:kept:kept]
	r.Left = state.Unread
	// This run leaves some of the new messages itself.
	leaves := kept < len(recent) && state.Through > 0 && recent[kept].Seq > state.Through
	if kept > 0 {
		oldest := recent[kept-1].Seq
		r.Spans = []*appv1.MessageSpan{{FromSeq: oldest, ToSeq: c.LastSeq, Messages: int32(kept)}}
		switch {
		case leaves:
			r.Left.Before = oldest
			if !state.Unread.any() {
				r.Left.After = state.Through
			}
		case r.Left.any():
			r.Left.Before = min(r.Left.Before, oldest)
		}
	}
	if !r.Left.any() {
		r.Left = unread{}
		return r, nil
	}
	if room := limit - kept; spans && !leaves && room > 0 {
		if err := s.readOn(ctx, q, owner, c, &r, room, chars); err != nil {
			return r, err
		}
	}
	return r, nil
}

// readOn adds the newest messages of r.Left that fit to r.
func (s *Service) readOn(ctx context.Context, q querier, owner int64, c chatInfo, r *reading, room, chars int) error {
	older, err := messagesForAI(ctx, q, owner, c, r.Left.After, r.Left.Before, room+1)
	if err != nil {
		return err
	}
	kept := 0
	for kept < min(room, len(older)) && chars+older[kept].chars() <= maxRunChars {
		chars += older[kept].chars()
		kept++
	}
	if kept > 0 {
		oldest := older[kept-1].Seq
		if next := r.Spans; len(next) > 0 && next[0].FromSeq == r.Left.Before {
			next[0].FromSeq, next[0].Messages = oldest, next[0].Messages+int32(kept)
		} else {
			r.Spans = append([]*appv1.MessageSpan{{FromSeq: oldest, ToSeq: r.Left.Before - 1, Messages: int32(kept)}}, next...)
		}
		r.Messages = append(r.Messages, older[:kept]...)
		r.Left.Before = oldest
	}
	if kept == len(older) || !r.Left.any() {
		r.Left = unread{}
	}
	return nil
}

// seqs are those of the messages read after state.Through (all of them
// without an analysis), and those in what was left unread.
func (r reading) seqs(state readState) (fresh, caughtUp []int64) {
	for _, m := range r.Messages {
		switch {
		case m.Seq > state.Through:
			fresh = append(fresh, m.Seq)
		case m.Seq > state.Unread.After && m.Seq < state.Unread.Before:
			caughtUp = append(caughtUp, m.Seq)
		}
	}
	return fresh, caughtUp
}

// leftByUnknown is what is unread after a run through `through` of which
// nothing else is known (the previous binary began it): all that came since
// the analyses, and what they left.
func (r readState) leftByUnknown(through int64) unread {
	if r.Through == 0 || through <= r.Through {
		return r.Unread
	}
	left := unread{After: r.Through, Before: through + 1}
	if r.Unread.any() {
		left.After = r.Unread.After
	}
	return left
}

// visibleForAI is the messages (alias msg) of chat $1 that owner $2 still
// sees from seq $3 on, as GetHistory pages them: those removed for everyone
// and service messages are among them.
const visibleForAI = `msg.chat_id = $1 AND msg.seq >= $3 AND NOT EXISTS (
	SELECT 1 FROM user_hidden_messages h WHERE h.user_id = $2 AND h.chat_id = msg.chat_id AND h.seq = msg.seq)`

// messagesForAI reads the newest messages after `after` and before
// `before` that owner sees, newest first.
func messagesForAI(ctx context.Context, q querier, owner int64, c chatInfo, after, before int64, limit int) ([]readMessage, error) {
	rows, err := q.Query(ctx, `
		SELECT msg.seq, msg.from_id, CASE WHEN msg.deleted_at IS NULL THEN msg.text ELSE '' END, msg.deleted_at IS NOT NULL
		FROM messages msg WHERE `+visibleForAI+` AND msg.seq > $4 AND msg.seq < $5
		ORDER BY msg.seq DESC LIMIT $6`, c.ID, owner, c.VisibleFrom, after, before, limit)
	if err != nil {
		return nil, fmt.Errorf("replyassist: messages to read: %w", err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[readMessage])
	if err != nil {
		return nil, fmt.Errorf("replyassist: messages to read: %w", err)
	}
	return out, nil
}

// waitingIn are those of seqs that wait for the owner's answer, oldest
// first.
func waitingIn(ctx context.Context, q querier, owner int64, c chatInfo, seqs []int64) ([]int64, error) {
	if len(seqs) == 0 {
		return nil, nil
	}
	return waitingSeqs(ctx, q, owner, c, slices.Min(seqs)-1, seqs, len(seqs))
}

// unreadMessages tells the owner of the messages of u; nil when none of
// them is left.
func unreadMessages(ctx context.Context, q querier, owner int64, c chatInfo, u unread) (*appv1.UnreadMessages, error) {
	if !u.any() {
		return nil, nil
	}
	var out appv1.UnreadMessages
	var first, last *time.Time
	// By date, not by seq: a message synced late has its date of then.
	err := q.QueryRow(ctx, `
		SELECT least(count(*), $6::int), min(msg.date), max(msg.date) FROM messages msg
		WHERE `+visibleForAI+` AND msg.seq > $4 AND msg.seq < $5 AND msg.deleted_at IS NULL`,
		c.ID, owner, c.VisibleFrom, u.After, u.Before, maxUnreadCounted).Scan(&out.Count, &first, &last)
	if err != nil {
		return nil, fmt.Errorf("replyassist: unread messages: %w", err)
	}
	if first == nil || last == nil {
		return nil, nil
	}
	out.FirstDate, out.LastDate = first.Unix(), last.Unix()
	return &out, nil
}

// maxTextless bounds the owner's messages without a text looked into.
const maxTextless = 50

// ownerWroteAfter reports whether owner wrote in c after seq. Service
// messages (a pin, someone added) are theirs too, but no writing.
func ownerWroteAfter(ctx context.Context, q querier, owner int64, c chatInfo, seq int64) (bool, error) {
	var wrote bool
	var textless [][]byte
	const theirs = visibleForAI + ` AND msg.seq > $4 AND msg.from_id = $2 AND msg.deleted_at IS NULL`
	err := q.QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM messages msg WHERE `+theirs+` AND msg.text <> ''),
			ARRAY(SELECT coalesce(msg.content, '') FROM messages msg WHERE `+theirs+` AND msg.text = '' ORDER BY msg.seq DESC LIMIT $5)`,
		c.ID, owner, c.VisibleFrom, seq, maxTextless).Scan(&wrote, &textless)
	if err != nil {
		return false, fmt.Errorf("replyassist: owner's newer messages: %w", err)
	}
	return wrote || slices.ContainsFunc(textless, func(content []byte) bool {
		var m appv1.Message
		return proto.Unmarshal(content, &m) != nil || m.GetAction() == nil
	}), nil
}
