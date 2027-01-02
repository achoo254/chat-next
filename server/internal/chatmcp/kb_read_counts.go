package chatmcp

import (
	"context"
	"errors"
	"time"

	"app.local/server/internal/kb"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// aiCallerMeta is the _meta key of a tool call in which tunelo says who
// asked: session, terminal or machine (apps/agent/src/mcp/remote-proxy.ts).
// It only sorts the read counts: it grants nothing.
const aiCallerMeta = "tunelo/caller"

// countTimeout bounds how long counting may hold an answer back.
const countTimeout = 2 * time.Second

type aiCallerKey struct{}

// withAICaller keeps the caller named in req for countAI.
func withAICaller(ctx context.Context, req *mcp.CallToolRequest) context.Context {
	if req == nil || req.Params == nil {
		return ctx
	}
	name, _ := req.Params.Meta[aiCallerMeta].(string)
	return context.WithValue(ctx, aiCallerKey{}, kb.AICallerOf(name))
}

// countAI counts a read of the knowledge base that succeeded. The answer
// never depends on it: a failure is only logged, and while the knowledge
// base takes no writes nothing is counted.
func (t *toolset) countAI(ctx context.Context, count func(context.Context, kb.AICaller) error) {
	caller, ok := ctx.Value(aiCallerKey{}).(kb.AICaller)
	if !ok {
		caller = kb.CallerOther
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), countTimeout)
	defer cancel()
	if err := count(ctx, caller); err != nil && !errors.Is(err, kb.ErrClosed) {
		t.h.cfg.Logger.Warn("knowledge base read not counted", "err", err)
	}
}
