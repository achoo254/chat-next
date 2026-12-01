package rpc

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"app.local/server/internal/kb"
	"connectrpc.com/connect"
)

// A memory undo that can no longer be done reaches the client with its own
// code word, so the page can say why.
func TestKBUndoErrorWords(t *testing.T) {
	for err, word := range map[error]string{
		kb.ErrUndoExpired: "kb_undo_expired",
		kb.ErrUndoUsed:    "kb_undo_used",
		kb.ErrUndoStale:   "kb_undo_stale",
	} {
		var ce *connect.Error
		if !errors.As(kbError(fmt.Errorf("wrapped: %w", err)), &ce) || ce.Code() != connect.CodeFailedPrecondition || !strings.HasPrefix(ce.Message(), word) {
			t.Fatalf("%v: got %v, want %s", err, ce, word)
		}
	}
}
