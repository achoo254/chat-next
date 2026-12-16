package engine

import (
	"context"
	"errors"
	"time"
)

// SetMaxInlineWait lets a test make a short wait count as a long one. Call it before the
// engine starts and restore after it stopped (register it as the first cleanup).
func SetMaxInlineWait(d time.Duration) (restore func()) {
	old := maxInlineWait
	maxInlineWait = d
	return func() { maxInlineWait = old }
}

// SetPollBudget lets a test make a look read fewer conversations per feature. Call it
// before the engine starts and restore after it stopped (register it as the first cleanup).
func SetPollBudget(n int) (restore func()) {
	old := pollBudget
	pollBudget = n
	return func() { pollBudget = old }
}

// SetAccountRead runs f each time the engine read an account and has not registered its runner yet.
// Call it before the engine starts and restore after it stopped (register it as the first cleanup).
func SetAccountRead(f func()) (restore func()) {
	old := accountRead
	accountRead = f
	return func() { accountRead = old }
}

// OutboxHeadIDs lists the ids of the rows the sender of the account would work on next.
func (e *Engine) OutboxHeadIDs(ctx context.Context, accountID int64) ([]int64, error) {
	heads, err := e.db.outboxHeads(ctx, accountID)
	if err != nil {
		return nil, err
	}
	ids := make([]int64, len(heads))
	for i, h := range heads {
		ids[i] = h.ID
	}
	return ids, nil
}

// RecordMessageKey records the key of message msg of conversation conv as Chat's message seq of chatID.
func RecordMessageKey(ctx context.Context, q querier, account int64, conv, msg string, chatID, seq int64) error {
	return insertMessage(ctx, q, messageKey{account, conv, msg}, chatID, seq, 1, "")
}

// IsMessageKeyTaken reports the error of a key already recorded for another Chat message.
func IsMessageKeyTaken(err error) bool { return errors.Is(err, errMessageKeyTaken) }

// SetLabelRetryEvery lets a test look for labels again soon after the owner's storage refused a
// file. Call it before the engine starts and restore after it stopped (register it as the first cleanup).
func SetLabelRetryEvery(d time.Duration) (restore func()) {
	old := labelRetryEvery
	labelRetryEvery = d
	return func() { labelRetryEvery = old }
}
