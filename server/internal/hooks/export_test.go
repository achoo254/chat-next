package hooks

import "context"

// PostMinorDigests posts the hourly digests now (tests).
func (s *Service) PostMinorDigests(ctx context.Context) error {
	return s.postMinorDigests(ctx)
}
