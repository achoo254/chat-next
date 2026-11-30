package engine

import (
	"context"
	"log/slog"
	"sync"
	"time"
)

const (
	// noticeGather is how long changes of an owner's people are gathered
	// into one notice: a sync renames many at once.
	noticeGather = time.Second
	// noticeTimeout bounds telling one owner.
	noticeTimeout = 5 * time.Second
)

// peopleNotice tells an owner's sessions that people of their bridge
// account were renamed or removed, so open views read the names again. Only
// the owner of the account may keep a profile of its people, so no one else
// is told.
//
// It always tells from its own goroutine: a person may be renamed while a
// transaction of package chat is open, and a second one would wait for it.
type peopleNotice struct {
	tell   func(ctx context.Context, owner, person int64) error
	logger *slog.Logger

	mu      sync.Mutex
	waiting map[int64]bool
}

// changed notes a change that is committed. One notice, naming any of the
// people changed, makes clients read all of them again.
func (n *peopleNotice) changed(owner, person int64) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.waiting[owner] {
		return
	}
	if n.waiting == nil {
		n.waiting = map[int64]bool{}
	}
	n.waiting[owner] = true
	time.AfterFunc(noticeGather, func() {
		// Before telling: what changes from now on needs another notice.
		n.mu.Lock()
		delete(n.waiting, owner)
		n.mu.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), noticeTimeout)
		defer cancel()
		if err := n.tell(ctx, owner, person); err != nil {
			n.logger.Warn("changed people of a bridge account not announced", "err", err)
		}
	})
}
