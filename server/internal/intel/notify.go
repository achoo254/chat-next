package intel

import (
	"context"

	"app.local/server/internal/push"
)

// announce tells the owner, once, that hot news waits: one push of one
// general line with a link to the news page, never the news itself (no
// text, name, customer or indicator). The items are then marked announced,
// so each hot item is pushed at most once. A failed push leaves them
// unannounced: the next hand-over tries again. Without a notifier nothing
// is pushed nor marked.
func (s *Service) announce(ctx context.Context, owner int64, ids []int64) {
	if len(ids) == 0 || s.notifier == nil {
		return
	}
	if _, err := s.notifier.NotifyIntelHot(ctx, owner, push.IntelHotNotice{At: s.now()}); err != nil {
		s.logger.Warn("security news push failed", "err", err)
		return
	}
	if _, err := s.pool.Exec(ctx, `UPDATE intel.items SET notified_at = $3 WHERE owner_id = $1 AND id = ANY($2) AND notified_at IS NULL`,
		owner, ids, s.now()); err != nil {
		s.logger.Warn("security news: marking the push failed", "err", err)
	}
}
