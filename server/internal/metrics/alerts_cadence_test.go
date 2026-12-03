package metrics

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// Every number below is made up.

func (f *valuesFixture) sourceStatus(id int64) string {
	f.t.Helper()
	var status string
	if err := f.st.Pool().QueryRow(f.ctx, `SELECT status FROM metrics.sources WHERE id = $1`, id).Scan(&status); err != nil {
		f.t.Fatal(err)
	}
	return status
}

// A bot posting a batch of reports once a day (several reports seconds
// apart) is silent only after twice its daily cadence, whatever else the
// chat carries; the items it did not read never set the cadence.
func TestSilenceFollowsReadCadence(t *testing.T) {
	f := newValuesFixture(t)
	now := time.Date(2026, 12, 3, 10, 0, 0, 0, saigon)
	f.svc.now = func() time.Time { return now }
	for d := range 7 {
		at := time.Date(2026, 11, 27+d, 4, 10, 0, 0, saigon)
		// Three businesses, two reports each, seconds apart.
		for i := range 6 {
			f.item(f.s1, fmt.Sprintf("r:%d:%d", d, i), at.Add(time.Duration(i)*time.Second), "read")
		}
		// Campaign messages and chatter the templates do not read.
		for i := range 4 {
			f.item(f.s1, fmt.Sprintf("x:%d:%d", d, i), at.Add(time.Duration(30+i)*time.Minute), "ignored")
		}
	}
	if err := f.svc.CheckAlerts(f.ctx, f.board); err != nil {
		t.Fatal(err)
	}
	if got := f.openAlerts(); got[AlertSilence] != 0 || f.sourceStatus(f.s1) != "ok" {
		t.Fatalf("a healthy daily source is silent: %v %s", got, f.sourceStatus(f.s1))
	}
	// Two days and more after the last batch it is silent.
	now = time.Date(2026, 12, 5, 6, 0, 0, 0, saigon)
	if err := f.svc.CheckAlerts(f.ctx, f.board); err != nil {
		t.Fatal(err)
	}
	if got := f.openAlerts(); got[AlertSilence] != 1 || f.sourceStatus(f.s1) != "silent" {
		t.Fatalf("a source quiet for two days: %v %s", got, f.sourceStatus(f.s1))
	}

	// Fewer than three read items: never silent, however many others came.
	for i := range 2 {
		f.item(f.s2, fmt.Sprintf("s2:r:%d", i), now.Add(-time.Duration(48-i)*time.Hour), "read")
	}
	for i := range 10 {
		f.item(f.s2, fmt.Sprintf("s2:x:%d", i), now.Add(-time.Duration(40-i)*time.Hour), "ignored")
	}
	if err := f.svc.CheckAlerts(f.ctx, f.board); err != nil {
		t.Fatal(err)
	}
	if got := f.sourceStatus(f.s2); got != "ok" {
		t.Fatalf("a source with two read items: %s", got)
	}
}

// Checking alerts takes the board before a source, as every writer does,
// so it cannot deadlock with a binding being set (board, then source).
func TestCheckAlertsLocksBoardFirst(t *testing.T) {
	f := newValuesFixture(t)
	now := time.Date(2026, 12, 3, 12, 0, 0, 0, saigon)
	f.svc.now = func() time.Time { return now }
	// Hourly items, the last 5 hours ago: the check turns the source silent
	// and opens an alert.
	for i := range 5 {
		f.item(f.s1, fmt.Sprintf("s1:%d", i), now.Add(-time.Duration(9-i)*time.Hour), "read")
	}
	ctx, cancel := context.WithTimeout(f.ctx, 20*time.Second)
	defer cancel()
	tx, err := f.st.Pool().Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	// What SetBinding does first: the board for update.
	if _, err := tx.Exec(ctx, `SELECT id FROM metrics.boards WHERE id = $1 FOR UPDATE`, f.board); err != nil {
		t.Fatal(err)
	}
	checked := make(chan error, 1)
	go func() { checked <- f.svc.CheckAlerts(ctx, f.board) }()
	time.Sleep(500 * time.Millisecond)
	// Then the source: asking it to read again.
	if _, err := tx.Exec(ctx, `UPDATE metrics.sources SET reread = true WHERE id = $1`, f.s1); err != nil {
		t.Fatalf("binding side: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("binding side commit: %v", err)
	}
	if err := <-checked; err != nil {
		t.Fatalf("alert side: %v", err)
	}
	if got := f.openAlerts(); got[AlertSilence] != 1 {
		t.Fatalf("silence after waiting for the board: %v", got)
	}
}

func TestRetryOnDeadlock(t *testing.T) {
	ctx := context.Background()
	for _, code := range []string{"40P01", "40001"} {
		calls := 0
		err := retryAborted(ctx, func() error {
			calls++
			if calls < txAttempts {
				return fmt.Errorf("wrapped: %w", &pgconn.PgError{Code: code})
			}
			return nil
		})
		if err != nil || calls != txAttempts {
			t.Fatalf("%s: %d calls, %v", code, calls, err)
		}
	}
	calls := 0
	err := retryAborted(ctx, func() error {
		calls++
		return &pgconn.PgError{Code: "40P01"}
	})
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || calls != txAttempts {
		t.Fatalf("always aborted: %d calls, %v", calls, err)
	}
	calls = 0
	if err := retryAborted(ctx, func() error { calls++; return pgx.ErrNoRows }); !errors.Is(err, pgx.ErrNoRows) || calls != 1 {
		t.Fatalf("other error: %d calls, %v", calls, err)
	}
}
