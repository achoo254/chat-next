package metrics

import (
	"context"
	"fmt"

	appv1 "app.local/server/gen/app/v1"
	"app.local/server/internal/chat"
)

// MetricReads tells how the viewer's own metric sources read messages
// (Message.metric_read): only sources on boards the viewer owns count, so
// another member of the same chat never learns that a source reads it. A
// message read by none of them is left out. It answers nothing while the
// feature is off for the viewer.
func (s *Service) MetricReads(ctx context.Context, viewer int64, keys map[int64][]int64) (map[chat.MessageKey]*appv1.MetricRead, error) {
	out := map[chat.MessageKey]*appv1.MetricRead{}
	if !s.Enabled(viewer) || len(keys) == 0 {
		return out, nil
	}
	var chats, seqs []int64
	for chatID, list := range keys {
		for _, seq := range list {
			chats, seqs = append(chats, chatID), append(seqs, seq)
		}
	}
	rows, err := s.pool.Query(ctx, `
		SELECT r.chat_id, r.seq, bool_or(r.status = 'read'), bool_or(r.status = 'unmatched'), count(p.id)::int
		FROM unnest($2::bigint[], $3::bigint[]) AS x(chat_id, seq)
		JOIN metrics.raw_items r ON r.chat_id = x.chat_id AND r.seq = x.seq
		JOIN metrics.sources s ON s.id = r.source_id
		JOIN metrics.boards b ON b.id = s.board_id AND b.owner_id = $1
		LEFT JOIN metrics.points p ON p.raw_item_id = r.id
		GROUP BY r.chat_id, r.seq`, viewer, chats, seqs)
	if err != nil {
		return nil, fmt.Errorf("metrics: message reads: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var k chat.MessageKey
		var read, unmatched bool
		var points int32
		if err := rows.Scan(&k.ChatID, &k.Seq, &read, &unmatched, &points); err != nil {
			return nil, fmt.Errorf("metrics: message reads: %w", err)
		}
		switch {
		case read:
			out[k] = &appv1.MetricRead{Status: appv1.MetricReadStatus_METRIC_READ_STATUS_READ, Points: points}
		case unmatched:
			out[k] = &appv1.MetricRead{Status: appv1.MetricReadStatus_METRIC_READ_STATUS_UNMATCHED}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("metrics: message reads: %w", err)
	}
	return out, nil
}
