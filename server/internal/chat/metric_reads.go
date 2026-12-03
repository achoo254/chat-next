package chat

import (
	"context"

	appv1 "app.local/server/gen/app/v1"
)

// MessageKey names a message.
type MessageKey struct {
	ChatID, Seq int64
}

// MetricReads tells how a viewer's own metric boards read messages
// (Message.metric_read, ADR 0036): package metrics answers for sources on
// the viewer's boards only, so other members of a chat never see it.
type MetricReads interface {
	MetricReads(ctx context.Context, viewer int64, keys map[int64][]int64) (map[MessageKey]*appv1.MetricRead, error)
}

// SetMetricReads connects the metric boards (nil while they are off).
func (s *Service) SetMetricReads(m MetricReads) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.metricReads = m
}

func (s *Service) metricReader() MetricReads {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.metricReads
}

// fillMetricReads sets metric_read on the history a viewer loads. It is a
// hint: a failure leaves the messages without it rather than failing the
// history.
func (s *Service) fillMetricReads(ctx context.Context, viewer int64, msgs []*appv1.Message) {
	m := s.metricReader()
	if m == nil || len(msgs) == 0 {
		return
	}
	keys := map[int64][]int64{}
	for _, msg := range msgs {
		if !msg.GetRecalled() {
			keys[msg.GetChatId()] = append(keys[msg.GetChatId()], msg.GetSeq())
		}
	}
	reads, err := m.MetricReads(ctx, viewer, keys)
	if err != nil {
		s.logger.Warn("metric reads of a history page failed", "err", err)
		return
	}
	for _, msg := range msgs {
		if r, ok := reads[MessageKey{msg.GetChatId(), msg.GetSeq()}]; ok {
			msg.MetricRead = r
		}
	}
}
