package engine

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"connectrpc.com/connect"
	"github.com/jackc/pgx/v5"

	"app.local/server/internal/bridge"
	"app.local/server/internal/chat"
	"app.local/server/internal/ratelimit"
)

// limitReaders bounds how often an owner asks the other app who read a message.
var limitReaders = ratelimit.Rule{Rate: 1.0 / 2, Burst: 20}

// ImportedMessageReaders implements chat.ImportedReaders: who read the owner's message seq
// of the synced chat chatID, as the other app tells, newest first. hidden is true when the
// app does not tell for that message (a group too big, a message too old) or cannot tell
// at all; ok is false when the message is not one of the owner's messages synced with an app.
func (e *Engine) ImportedMessageReaders(ctx context.Context, owner, chatID, seq int64) (readers []chat.ImportedReader, hidden, ok bool, err error) {
	var accountID int64
	var conv, msgID string
	err = e.db.pool.QueryRow(ctx, `
		SELECT x.account_id, x.external_chat_id, x.external_msg_id
		FROM external_messages x
		JOIN external_accounts a ON a.id = x.account_id
		JOIN messages m ON m.chat_id = x.chat_id AND m.seq = x.seq
		WHERE x.chat_id = $1 AND x.seq = $2 AND a.owner_id = $3 AND m.from_id = $3 AND m.deleted_at IS NULL
		ORDER BY x.account_id LIMIT 1`, chatID, seq, owner).Scan(&accountID, &conv, &msgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, false, nil
	}
	if err != nil {
		return nil, false, false, fmt.Errorf("bridge: readers message: %w", err)
	}
	a, err := e.ownedAccount(ctx, owner, accountID)
	if err != nil {
		return nil, false, false, err
	}
	rr, can := e.adapters[a.Source].(bridge.ReadersReader)
	if !can || a.Status == "stopped" {
		return nil, true, true, nil
	}
	if e.limiter != nil && !e.limiter.Allow(limitReaders, fmt.Sprintf("bridge-readers:%d", owner)) {
		return nil, false, false, connect.NewError(connect.CodeResourceExhausted, errors.New("rate_limited: too many read lists asked"))
	}
	session, err := e.box.Open(a.Secret, bridge.SecretAAD(a.ID, a.OwnerID, a.Source))
	if err != nil {
		return nil, true, true, nil
	}
	got, err := rr.MessageReaders(ctx, bridge.Account{ID: fmt.Sprint(a.ID), Session: session, State: a.UpdateState}, conv, msgID)
	var limit *bridge.RateLimitError
	switch {
	case errors.Is(err, bridge.ErrReadersHidden):
		return nil, true, true, nil
	case errors.As(err, &limit):
		return nil, false, false, connect.NewError(connect.CodeResourceExhausted, fmt.Errorf("rate_limited: the other app asks to wait %v", limit.RetryAfter))
	case err != nil:
		// The app could not be asked now (no connection, session refused): said, not an error of Chat.
		e.logger.Warn("bridge: who read a message could not be asked", "account", a.ID, "err", err)
		return nil, false, false, connect.NewError(connect.CodeUnavailable, errors.New("bridge_unavailable: the other app could not be asked"))
	}
	readers = make([]chat.ImportedReader, 0, len(got))
	for _, r := range got {
		id, err := e.db.ensurePuppet(ctx, a, r.Participant)
		if err != nil {
			return nil, false, false, err
		}
		if id == owner {
			continue
		}
		readers = append(readers, chat.ImportedReader{UserID: id, At: r.At})
	}
	slices.SortStableFunc(readers, func(x, y chat.ImportedReader) int { return y.At.Compare(x.At) })
	return readers, false, true, nil
}

var _ chat.ImportedReaders = (*Engine)(nil)
