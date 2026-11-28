package chat

import (
	"context"
	"fmt"
	"time"

	appv1 "app.local/server/gen/app/v1"
	"github.com/jackc/pgx/v5"
	"google.golang.org/protobuf/proto"
)

// ServiceLinesNear lists the live system lines of this chat that from posted
// with the same action as a, dated within window of at, closest first.
//
// The bridge asks before importing a system line of the other app that the
// owner caused: a pin, a rename or a member change made in Chat already posted
// Chat's own line, and the other app's line of the same change comes back a
// moment later. Finding Chat's line lets the bridge link the two instead of
// showing the change twice.
func (it *ImportTx) ServiceLinesNear(ctx context.Context, from int64, a *appv1.MessageAction, at time.Time, window time.Duration) ([]int64, error) {
	rows, err := it.t.tx.Query(ctx, `
		SELECT seq, content FROM messages
		WHERE chat_id = $1 AND from_id = $2 AND deleted_at IS NULL AND text = '' AND content IS NOT NULL
			AND date BETWEEN $3 AND $4
		ORDER BY abs(extract(epoch FROM date - $5::timestamptz)), seq`,
		it.c.ID, from, at.Add(-window), at.Add(window), at)
	if err != nil {
		return nil, fmt.Errorf("chat: service lines near: %w", err)
	}
	type line struct {
		seq     int64
		content []byte
	}
	lines, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (line, error) {
		var l line
		err := r.Scan(&l.seq, &l.content)
		return l, err
	})
	if err != nil {
		return nil, fmt.Errorf("chat: service lines near: %w", err)
	}
	var out []int64
	for _, l := range lines {
		var m appv1.Message
		if proto.Unmarshal(l.content, &m) != nil || m.GetAction() == nil {
			continue
		}
		if sameServiceAction(m.GetAction(), a) {
			out = append(out, l.seq)
		}
	}
	return out, nil
}

// sameServiceAction reports whether two system lines say the same change. A new
// photo is the same change whatever photo each side names: Chat's line carries
// the photo, the other app's line none.
func sameServiceAction(stored, a *appv1.MessageAction) bool {
	if stored.GetPhotoChanged() != nil && a.GetPhotoChanged() != nil {
		return true
	}
	return proto.Equal(stored, a)
}
