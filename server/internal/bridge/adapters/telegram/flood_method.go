package telegram

import (
	"context"
	"errors"

	"github.com/gotd/td/bin"
	"github.com/gotd/td/telegram"
	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"
)

// floodMethodError carries the name of the Telegram call a FloodWait answered, so the
// log of a deferred round says which call was throttled. It unwraps to the original error.
type floodMethodError struct {
	method string
	err    error
}

func (e *floodMethodError) Error() string { return e.err.Error() }
func (e *floodMethodError) Unwrap() error { return e.err }

// tagFloodMethod marks a FloodWait with the name of the call that drew it.
func tagFloodMethod() telegram.Middleware {
	return telegram.MiddlewareFunc(func(next tg.Invoker) telegram.InvokeFunc {
		return func(ctx context.Context, input bin.Encoder, output bin.Decoder) error {
			err := next.Invoke(ctx, input, output)
			if _, ok := tgerr.AsFloodWait(err); !ok {
				return err
			}
			named, ok := input.(interface{ TypeName() string })
			if !ok {
				return err
			}
			return &floodMethodError{method: named.TypeName(), err: err}
		}
	})
}

// floodMethod is the call name tagFloodMethod put on err, "" when there is none.
func floodMethod(err error) string {
	var m *floodMethodError
	if errors.As(err, &m) {
		return m.method
	}
	return ""
}
