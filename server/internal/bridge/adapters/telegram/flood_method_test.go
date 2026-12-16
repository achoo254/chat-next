package telegram

import (
	"context"
	"errors"
	"testing"
	"time"

	"app.local/server/internal/bridge"
	"github.com/gotd/td/bin"
	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"
)

type invokerFunc func(ctx context.Context, input bin.Encoder, output bin.Decoder) error

func (f invokerFunc) Invoke(ctx context.Context, input bin.Encoder, output bin.Decoder) error {
	return f(ctx, input, output)
}

func TestAFloodWaitNamesTheCallThatDrewIt(t *testing.T) {
	flood := invokerFunc(func(context.Context, bin.Encoder, bin.Decoder) error { return tgerr.New(420, "FLOOD_WAIT_23") })
	err := tagFloodMethod().Handle(flood).Invoke(context.Background(), &tg.MessagesGetDialogsRequest{}, nil)
	var limit *bridge.RateLimitError
	if !errors.As(translate(err), &limit) {
		t.Fatalf("translate: %v, want a RateLimitError", err)
	}
	if limit.Method != "messages.getDialogs" || limit.RetryAfter != 23*time.Second {
		t.Fatalf("got method %q wait %v", limit.Method, limit.RetryAfter)
	}
	other := invokerFunc(func(context.Context, bin.Encoder, bin.Decoder) error { return tgerr.New(400, "PEER_ID_INVALID") })
	if err := tagFloodMethod().Handle(other).Invoke(context.Background(), &tg.MessagesGetDialogsRequest{}, nil); floodMethod(err) != "" {
		t.Fatalf("a refusal was tagged: %v", err)
	}
}
