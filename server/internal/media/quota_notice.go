package media

import (
	"context"
	"fmt"
	"time"
)

// QuotaNotifier tells a user their file storage is full or almost full; the
// assistant implements it.
type QuotaNotifier interface {
	NotifyStorageQuota(ctx context.Context, userID, used, quota int64, full bool) error
}

const (
	// quotaNearPercent is the share of the quota from which a user is told
	// their storage is almost full.
	quotaNearPercent = 90
	// quotaNoticeEvery is how often one user is told the same thing at most:
	// a full storage refuses every upload, and an import makes many.
	quotaNoticeEvery = 24 * time.Hour
	// quotaNoticeTimeout bounds telling one user.
	quotaNoticeTimeout = 10 * time.Second
)

type quotaNoticeKey struct {
	owner int64
	full  bool
}

// SetQuotaNotifier connects the assistant.
func (s *Service) SetQuotaNotifier(n QuotaNotifier) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.quotaNotifier = n
}

// noteQuota tells owner, at most once per quotaNoticeEvery for each of full
// and almost full, that they use used bytes of their quota. It tells from its
// own goroutine: the caller may hold the owner's quota lock in a transaction.
func (s *Service) noteQuota(owner, used int64, full bool) {
	s.mu.Lock()
	n := s.quotaNotifier
	key := quotaNoticeKey{owner: owner, full: full}
	if n == nil || s.now().Sub(s.quotaNoticed[key]) < quotaNoticeEvery {
		s.mu.Unlock()
		return
	}
	if s.quotaNoticed == nil {
		s.quotaNoticed = map[quotaNoticeKey]time.Time{}
	}
	s.quotaNoticed[key] = s.now()
	s.mu.Unlock()
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), quotaNoticeTimeout)
		defer cancel()
		if err := n.NotifyStorageQuota(ctx, owner, used, s.cfg.UserQuotaBytes, full); err != nil {
			s.logger.Warn("storage quota notice not delivered", "user_id", owner, "full", full, "err", err)
		}
	}()
}

// nearQuota says used bytes reach the share of the quota a user is told about.
func (s *Service) nearQuota(used int64) bool {
	return used*100 >= s.cfg.UserQuotaBytes*quotaNearPercent
}

// RoomBelowNotice says owner can store size more bytes and still stay under
// the share of the quota they are told about: what a background copy of old
// files may use, leaving the rest for new ones.
func (s *Service) RoomBelowNotice(ctx context.Context, owner, size int64) (bool, error) {
	var used int64
	if err := s.pool.QueryRow(ctx, `
		SELECT (SELECT coalesce(sum(size), 0) FROM files WHERE tenant_id = $1 AND owner_id = $2)
			+ (SELECT coalesce(sum(size), 0) FROM uploads
				WHERE tenant_id = $1 AND owner_id = $2 AND completed_at IS NULL AND expires_at > now())`,
		s.cfg.TenantID, owner).Scan(&used); err != nil {
		return false, fmt.Errorf("media: storage used: %w", err)
	}
	return !s.nearQuota(used + size), nil
}
