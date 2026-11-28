package telegram

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/gotd/td/telegram"
	"github.com/gotd/td/tg"
)

// TestTheAnswerOfAChangeReachesTheUpdateManagerOnlyWhenTheChangeWorked: the system
// line Telegram posts for a change made from Chat (pinned, added, removed) comes in
// that answer; it must reach the update manager now, not with the next event.
func TestTheAnswerOfAChangeReachesTheUpdateManagerOnlyWhenTheChangeWorked(t *testing.T) {
	got := make(chan tg.UpdatesClass, 2)
	c := &conn{}
	c.setManager(telegram.UpdateHandlerFunc(func(_ context.Context, u tg.UpdatesClass) error {
		got <- u
		return nil
	}))
	ctx := context.Background()
	answer := &tg.Updates{Updates: []tg.UpdateClass{&tg.UpdatePinnedChannelMessages{ChannelID: 1, Pinned: true, Messages: []int{7}}}}

	if err := c.applyResult(ctx, answer, nil); err != nil {
		t.Fatalf("applyResult = %v, want nil", err)
	}
	select {
	case u := <-got:
		if u != answer {
			t.Fatalf("the manager got %v, want the answer", u)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the answer of a change that worked did not reach the update manager")
	}

	refused := errors.New("refused")
	if err := c.applyResult(ctx, answer, refused); !errors.Is(err, refused) {
		t.Fatalf("applyResult = %v, want the error back", err)
	}
	if err := c.applyResult(ctx, nil, nil); err != nil {
		t.Fatalf("applyResult(nil) = %v, want nil", err)
	}
	select {
	case u := <-got:
		t.Fatalf("the manager got %v after a failed or empty answer", u)
	case <-time.After(300 * time.Millisecond):
	}
}
