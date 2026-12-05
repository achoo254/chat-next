package kb

import (
	"context"
	"errors"
	"log/slog"
	"time"
)

// Housekeeping timing.
const (
	// housekeepEvery is how often queued objects of deleted files go.
	housekeepEvery = 10 * time.Minute
	// purgeEvery is how often PurgeExpired runs. A process restarted more
	// often still runs it once housekeepEvery after it starts.
	purgeEvery = 24 * time.Hour
)

// RunHousekeeping runs PurgeExpired and the privacy log trim once a day, and IndexStale, the security news prune and
// CollectObjects every ten minutes, until ctx ends. While the switch refuses them (any state but
// chat, or the hold) it only notes that at debug level and tries again.
func (s *Service) RunHousekeeping(ctx context.Context, logger *slog.Logger) {
	s.runHousekeeping(ctx, logger, housekeepEvery)
}

func (s *Service) runHousekeeping(ctx context.Context, logger *slog.Logger, every time.Duration) {
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	var lastPurge time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			lastPurge = s.housekeep(ctx, logger, lastPurge)
		}
	}
}

// housekeep runs one round and returns when PurgeExpired last ran. A
// failure other than a closed switch leaves the time as it was, so the next
// round tries again.
func (s *Service) housekeep(ctx context.Context, logger *slog.Logger, lastPurge time.Time) time.Time {
	now := s.now()
	if lastPurge.IsZero() || now.Sub(lastPurge) >= purgeEvery {
		// Apart from the switch: the log is kept whatever state the
		// knowledge base is in, and trimmed by its own rules.
		if n, err := s.trimPrivacyLog(ctx); err != nil {
			if ctx.Err() == nil {
				logger.Error("knowledge base privacy log trim failed", "err", err)
			}
		} else if n > 0 {
			logger.Info("knowledge base privacy log trimmed", "segments", n)
		}
		res, err := s.PurgeExpired(ctx)
		switch {
		case errors.Is(err, ErrClosed):
			logger.Debug("knowledge base purge skipped: closed", "err", err)
			return now
		case err != nil:
			if ctx.Err() == nil {
				logger.Error("knowledge base purge failed", "err", err)
			}
			return lastPurge
		}
		if res != (PurgeResult{}) {
			logger.Info("knowledge base purged", "documents", res.Documents, "undos", res.Undos, "operations", res.Operations,
				"pending_files", res.PendingFiles, "objects", res.Objects, "accounts", res.Accounts, "voids", res.Voids)
		}
		return now
	}
	s.indexStale(ctx, logger)
	s.pruneIntelRound(ctx, logger)
	s.retryArchJoinsRound(ctx, logger)
	n, err := s.CollectObjects(ctx)
	switch {
	case errors.Is(err, ErrClosed):
		logger.Debug("knowledge base object collection skipped: closed", "err", err)
	case err != nil:
		if ctx.Err() == nil {
			logger.Error("knowledge base object collection failed", "err", err)
		}
	case n > 0:
		logger.Info("knowledge base objects deleted", "objects", n)
	}
	return lastPurge
}

// pruneIntelRound drops the security news past IntelKeepFor.
func (s *Service) pruneIntelRound(ctx context.Context, logger *slog.Logger) {
	n, err := s.pruneIntel(ctx)
	switch {
	case errors.Is(err, ErrClosed):
		logger.Debug("knowledge base security news prune skipped: closed", "err", err)
	case err != nil:
		if ctx.Err() == nil {
			logger.Error("knowledge base security news prune failed", "err", err)
		}
	case n > 0:
		logger.Info("knowledge base security news pruned", "items", n)
	}
}

// indexStale indexes, batch by batch, the documents whose index is missing
// or older than the rules.
func (s *Service) indexStale(ctx context.Context, logger *slog.Logger) {
	total := 0
	for ctx.Err() == nil {
		n, err := s.IndexStale(ctx)
		switch {
		case errors.Is(err, ErrClosed):
			logger.Debug("knowledge base indexing skipped: closed", "err", err)
			return
		case err != nil:
			if ctx.Err() == nil {
				logger.Error("knowledge base indexing failed", "err", err)
			}
			return
		}
		total += n
		if n < reindexBatch {
			break
		}
	}
	if total > 0 {
		logger.Info("knowledge base documents indexed", "documents", total)
	}
}
