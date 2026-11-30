package media

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5/pgxpool"
)

// removalLockKey names the advisory lock between the removal of stored
// objects (shared) and a backup (exclusive). The backup takes it before it
// opens the snapshot it dumps and keeps it until every object that snapshot
// references is in the backup, so no object disappears in between. Its
// session holds the lock: a backup that dies or times out releases it
// (infra/chat/offsite-backup/make-set.py uses the same key).
const removalLockKey = "media:object-removal"

// WhileRemovalAllowed runs remove while no backup can start, and reports
// false without running it when one is running: the caller tries again on
// its next sweep. Rows that reference objects must be deleted inside remove
// together with the objects themselves.
func WhileRemovalAllowed(ctx context.Context, pool *pgxpool.Pool, remove func() error) (ran bool, err error) {
	conn, err := pool.Acquire(ctx)
	if err != nil {
		return false, fmt.Errorf("media: removal lock: %w", err)
	}
	locked := false
	defer func() {
		if locked {
			if _, uerr := conn.Exec(context.WithoutCancel(ctx), `SELECT pg_advisory_unlock_shared(hashtextextended($1, 0))`, removalLockKey); uerr != nil {
				// Closing the connection releases the lock; the pool drops it.
				_ = conn.Conn().Close(context.WithoutCancel(ctx))
			}
		}
		conn.Release()
	}()
	if err := conn.QueryRow(ctx, `SELECT pg_try_advisory_lock_shared(hashtextextended($1, 0))`, removalLockKey).Scan(&locked); err != nil {
		return false, fmt.Errorf("media: removal lock: %w", err)
	}
	if !locked {
		return false, nil
	}
	return true, remove()
}
