package privacy

import (
	"fmt"

	"app.local/server/internal/intel"
	"github.com/jackc/pgx/v5"
)

// intelFile holds the user's security news (ADR 0040): every item with its
// text opened, its band, trust, score, CVE ids, entities, link hosts and
// times. It is written whether or not the security news is on now, so items
// kept while it was on are never left out.
const intelFile = "intel.json"

func (w *exportWriter) writeIntel() error {
	box, err := intel.NewTextBox(w.s.cfg.SessionKey, w.s.cfg.SessionKeyPrevious)
	if err != nil {
		return fmt.Errorf("privacy: export security news: %w", err)
	}
	var items []intel.ExportedItem
	err = pgx.BeginTxFunc(w.ctx, w.s.pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		var err error
		items, err = intel.ExportOwner(w.ctx, tx, w.job.userID, box)
		return err
	})
	if err != nil {
		return fmt.Errorf("privacy: export security news: %w", err)
	}
	return w.writeJSON(intelFile, map[string]any{"items": items})
}
