package intel

import (
	"context"
	"fmt"
	"time"

	"app.local/server/internal/sealbox"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// ExportedItem is one item in the owner's data export, its text opened.
type ExportedItem struct {
	ID          int64      `json:"id"`
	Key         string     `json:"key"`
	Category    string     `json:"category"`
	Band        string     `json:"band"`
	Trust       string     `json:"trust"`
	Score       int        `json:"score"`
	Text        string     `json:"text"`
	Unreadable  bool       `json:"unreadable,omitempty"`
	CVEs        []string   `json:"cves"`
	Entities    []string   `json:"entities"`
	LinkHosts   []string   `json:"link_hosts"`
	ChatCount   int        `json:"chat_count"`
	FirstSeenAt time.Time  `json:"first_seen_at"`
	LastSeenAt  time.Time  `json:"last_seen_at"`
	ReadAt      *time.Time `json:"read_at"`
	NotifiedAt  *time.Time `json:"notified_at"`
	CreatedAt   time.Time  `json:"created_at"`
}

// ExportOwner returns every item of the owner for the data export, with its
// text opened by box (the export is the owner's own copy). It runs inside
// the export's transaction, whether or not the feature is on now.
func ExportOwner(ctx context.Context, tx pgx.Tx, ownerID int64, box *sealbox.Box) ([]ExportedItem, error) {
	rows, err := tx.Query(ctx, `
		SELECT id, item_key, category, band, trust, score, text_sealed, cves, entities, link_hosts, chat_count,
			first_seen_at, last_seen_at, read_at, notified_at, created_at
		FROM intel.items WHERE owner_id = $1 ORDER BY id`, ownerID)
	if err != nil {
		return nil, fmt.Errorf("intel: export: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (ExportedItem, error) {
		var it ExportedItem
		var sealed []byte
		var score, chats int16
		if err := r.Scan(&it.ID, &it.Key, &it.Category, &it.Band, &it.Trust, &score, &sealed, &it.CVEs, &it.Entities, &it.LinkHosts,
			&chats, &it.FirstSeenAt, &it.LastSeenAt, &it.ReadAt, &it.NotifiedAt, &it.CreatedAt); err != nil {
			return it, err
		}
		it.Score, it.ChatCount = int(score), int(chats)
		if plain, err := box.Open(sealed, textAAD(ownerID, it.Key)); err == nil {
			it.Text = string(plain)
		} else {
			it.Unreadable = true
		}
		return it, nil
	})
	if err != nil {
		return nil, fmt.Errorf("intel: export: %w", err)
	}
	return out, nil
}

// ResealTexts seals every item text under sessionKey, opening it with
// sessionKey or previousKey (key rotation). A text neither opens is counted
// as unreadable; its item then shows without text until it is sent again.
func ResealTexts(ctx context.Context, pool *pgxpool.Pool, sessionKey, previousKey []byte) (sealbox.Count, error) {
	var n sealbox.Count
	box, err := NewTextBox(sessionKey, previousKey)
	if err != nil {
		return n, err
	}
	type row struct {
		id, owner int64
		key       string
		sealed    []byte
	}
	rows, err := pool.Query(ctx, `SELECT id, owner_id, item_key, text_sealed FROM intel.items ORDER BY id`)
	if err != nil {
		return n, fmt.Errorf("intel: reseal: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
		var x row
		err := r.Scan(&x.id, &x.owner, &x.key, &x.sealed)
		return x, err
	})
	if err != nil {
		return n, fmt.Errorf("intel: reseal: %w", err)
	}
	for _, r := range list {
		out, changed, err := box.Reseal(r.sealed, textAAD(r.owner, r.key))
		switch {
		case err != nil:
			n.Unreadable++
		case !changed:
			n.Current++
		default:
			// A newer hand-over meanwhile wins: only the text read is replaced.
			tag, err := pool.Exec(ctx, `UPDATE intel.items SET text_sealed = $3 WHERE id = $1 AND text_sealed = $2`, r.id, r.sealed, out)
			if err != nil {
				return n, fmt.Errorf("intel: reseal: %w", err)
			}
			if tag.RowsAffected() == 1 {
				n.Resealed++
			}
		}
	}
	return n, nil
}
