package hooks

import (
	"context"
	"time"
)

// PostMinorDigests posts the hourly digests now (tests).
func (s *Service) PostMinorDigests(ctx context.Context) error {
	return s.postMinorDigests(ctx)
}

// PostWaiting posts the waiting alerts now (tests).
func (s *Service) PostWaiting(ctx context.Context) error {
	return s.postWaiting(ctx)
}

// SetAlertWait changes how long a new alert waits for a level (tests).
func (s *Service) SetAlertWait(d time.Duration) {
	s.waitFor = d
}
