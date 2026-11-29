package engine

import "time"

// SetMaxInlineWait lets a test make a short wait count as a long one. Call it before the
// engine starts and restore after it stopped (register it as the first cleanup).
func SetMaxInlineWait(d time.Duration) (restore func()) {
	old := maxInlineWait
	maxInlineWait = d
	return func() { maxInlineWait = old }
}

// SetAccountRead runs f each time the engine read an account and has not registered its runner yet.
// Call it before the engine starts and restore after it stopped (register it as the first cleanup).
func SetAccountRead(f func()) (restore func()) {
	old := accountRead
	accountRead = f
	return func() { accountRead = old }
}
