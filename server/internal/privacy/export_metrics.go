package privacy

import (
	"encoding/json"
	"fmt"

	"app.local/server/internal/metrics"
	"github.com/jackc/pgx/v5"
)

// metricsFile holds the user's metric boards (ADR 0036): boards, sources
// (without webhook secrets), templates, metrics and bindings, the items read
// (references only), values and their edits, conflicts, alerts, analyses
// and suggestions, file versions (names and digests), webhook dead letters,
// notes and the entry log. It is written whether or not metric boards are on now,
// so boards made while they were on are never left out.
const metricsFile = "metrics.json"

func (w *exportWriter) writeMetrics() error {
	var parts map[string]json.RawMessage
	err := pgx.BeginTxFunc(w.ctx, w.s.pool, pgx.TxOptions{AccessMode: pgx.ReadOnly, IsoLevel: pgx.RepeatableRead}, func(tx pgx.Tx) error {
		var err error
		parts, err = metrics.ExportOwner(w.ctx, tx, w.job.userID)
		return err
	})
	if err != nil {
		return fmt.Errorf("privacy: export metric boards: %w", err)
	}
	return w.writeJSON(metricsFile, parts)
}
