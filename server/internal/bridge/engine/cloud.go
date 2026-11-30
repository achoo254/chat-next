package engine

import (
	"context"

	"app.local/server/internal/bridge"
	"app.local/server/internal/chat"
)

// pinCloud pins the chat of the account's own storage conversation (bridge.CloudReader)
// the first time the engine sees both. Chat remembers that it did, so a chat the owner
// unpins stays unpinned.
func (r *runner) pinCloud(ctx context.Context) error {
	reader, ok := r.adapter.(bridge.CloudReader)
	if !ok {
		return nil
	}
	l := r.links[reader.CloudConversation(r.acct)]
	if l == nil || r.cloudLink == l.ID {
		return nil
	}
	if err := r.withLink(ctx, l, func(it *chat.ImportTx) error { return it.PinOwnerCloud(ctx) }); err != nil {
		return err
	}
	r.cloudLink = l.ID
	return nil
}
