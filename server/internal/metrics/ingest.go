package metrics

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"app.local/server/internal/metrics/reader"
	"github.com/jackc/pgx/v5"
	"golang.org/x/text/unicode/norm"
)

// Reading an item (the core every adapter feeds):
//
//   - A deleted item keeps its values; its raw item is flagged.
//   - An item already read at the same version is not read again, unless
//     the source asked to read everything again (a template changed).
//   - The same content (digest) within duplicateWindow of another item of
//     the source is a duplicate: no values.
//   - Every template of the source reads it; the best result is the item's
//     status (read with the most values, then unmatched with the fewest
//     missing labels, else ignored). Values come from every template that
//     read it, each for the metrics bound to that template, so a template
//     taught later for new lines does not take the values of the metrics
//     still bound to an older one. Only fields a metric is bound to give
//     values: a number the user did not bind (a month-on-month ratio, say)
//     is never stored.
//   - One value per metric, source and period: a newer message of the same
//     period overwrites it, an older one does not, and a value typed by hand
//     is never overwritten. An edited message overwrites its own values and
//     records each change in point_edits with the source as editor; values
//     it no longer holds go.

// duplicateWindow is how close two items with the same content must be to
// count as one.
const duplicateWindow = 10 * time.Minute

// saigon is the time zone periods are counted in (Asia/Saigon, no DST).
var saigon = time.FixedZone("ICT", 7*60*60)

// Raw item statuses and error words.
const (
	itemDuplicate     = "duplicate"
	errMissingAnchors = "missing_anchors"
	errUnitMismatch   = "unit_mismatch"
)

type storedTemplate struct {
	id  int64
	tpl reader.Template
}

// binding is a metric bound to a field of a template of the source.
type binding struct {
	metricID int64
	field    string
	unit     string
	period   string
}

// sourceState is a source being read inside one transaction.
type sourceState struct {
	ref       SourceRef
	templates []storedTemplate
	// bindings by template id.
	bindings map[int64][]binding
}

func loadSourceState(ctx context.Context, q querier, ref SourceRef) (*sourceState, error) {
	st := &sourceState{ref: ref, bindings: map[int64][]binding{}}
	rows, err := q.Query(ctx, `SELECT id, spec FROM metrics.templates WHERE source_id = $1 ORDER BY id`, ref.ID)
	if err != nil {
		return nil, fmt.Errorf("metrics: load templates: %w", err)
	}
	st.templates, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (storedTemplate, error) {
		var t storedTemplate
		var spec []byte
		if err := r.Scan(&t.id, &spec); err != nil {
			return t, err
		}
		if err := json.Unmarshal(spec, &t.tpl); err != nil {
			return t, fmt.Errorf("template %d: %w", t.id, err)
		}
		return t, nil
	})
	if err != nil {
		return nil, fmt.Errorf("metrics: load templates: %w", err)
	}
	rows, err = q.Query(ctx, `
		SELECT b.template_id, b.metric_id, b.field_key, m.unit, m.period FROM metrics.metric_bindings b
		JOIN metrics.metrics m ON m.id = b.metric_id WHERE b.source_id = $1 ORDER BY b.metric_id`, ref.ID)
	if err != nil {
		return nil, fmt.Errorf("metrics: load bindings: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var tplID int64
		var b binding
		if err := rows.Scan(&tplID, &b.metricID, &b.field, &b.unit, &b.period); err != nil {
			return nil, fmt.Errorf("metrics: load bindings: %w", err)
		}
		st.bindings[tplID] = append(st.bindings[tplID], b)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("metrics: load bindings: %w", err)
	}
	return st, nil
}

// templateRead is what one template read from an item.
type templateRead struct {
	id  int64
	res reader.Result
}

// readAll reads text with every template: the best result (the template id
// is 0 when there is none) and every template that read it.
func readAll(templates []storedTemplate, text string, at time.Time) (int64, reader.Result, []templateRead) {
	bestID := int64(0)
	best := reader.Result{Status: reader.StatusIgnored}
	var reads []templateRead
	rank := func(r reader.Result) (int, int) {
		switch r.Status {
		case reader.StatusRead:
			return 2, len(r.Values)
		case reader.StatusUnmatched:
			return 1, -len(r.Missing)
		default:
			return 0, 0
		}
	}
	for _, t := range templates {
		r := t.tpl.Read(text, at.In(saigon))
		if r.Status == reader.StatusRead {
			reads = append(reads, templateRead{id: t.id, res: r})
		}
		a, b := rank(r)
		c, d := rank(best)
		if a > c || a == c && b > d && a > 0 {
			bestID, best = t.id, r
		}
	}
	return bestID, best, reads
}

// canonicalUnit spells a metric's unit the way the reader does.
func canonicalUnit(u string) string {
	switch l := norm.NFC.String(strings.ToLower(strings.TrimSpace(u))); l {
	case "triệu", "tr":
		return "tr"
	case "tỷ", "tỉ":
		return "tỷ"
	case "k", "%", "":
		return l
	default:
		return u
	}
}

// periodStart is the start of the metric period a value belongs to: the
// period its heading names, else the item time (exactly, for a point
// metric).
func periodStart(v reader.Value, period string, at time.Time) time.Time {
	if v.Period != nil {
		y, m, d := reader.Align(v.Period.Year, v.Period.Month, v.Period.Day, period)
		return time.Date(y, time.Month(m), d, 0, 0, 0, 0, saigon)
	}
	if period == "point" {
		return at
	}
	local := at.In(saigon)
	y, m, d := reader.Align(local.Year(), int(local.Month()), local.Day(), period)
	return time.Date(y, time.Month(m), d, 0, 0, 0, 0, saigon)
}

type newPoint struct {
	metricID int64
	start    time.Time
	value    string
}

// pointsOf turns a read result into values for the bound metrics; ok is
// false when a unit did not convert (that value is left out).
func (st *sourceState) pointsOf(tplID int64, res reader.Result, at time.Time) ([]newPoint, bool) {
	ok := true
	var out []newPoint
	for _, b := range st.bindings[tplID] {
		for _, v := range res.Values {
			if v.Key != b.field {
				continue
			}
			converted, convertible := reader.Convert(v.Value, v.Unit, canonicalUnit(b.unit))
			if !convertible {
				ok = false
				continue
			}
			out = append(out, newPoint{metricID: b.metricID, start: periodStart(v, b.period, at), value: converted})
		}
	}
	return out, ok
}

// ingest reads one item into raw_items and points (see the comment at the
// top). force reads it again even at the same version.
func (st *sourceState) ingest(ctx context.Context, tx pgx.Tx, it Item, force bool) error {
	var itemID int64
	var version int
	var status string
	var flagged bool
	err := tx.QueryRow(ctx, `
		SELECT id, edit_version, status, origin_deleted_at IS NOT NULL FROM metrics.raw_items
		WHERE source_id = $1 AND external_ref = $2 FOR UPDATE`, st.ref.ID, it.Ref).Scan(&itemID, &version, &status, &flagged)
	found := err == nil
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("metrics: load raw item: %w", err)
	}
	if it.Deleted {
		if found && !flagged {
			if _, err := tx.Exec(ctx, `UPDATE metrics.raw_items SET origin_deleted_at = now() WHERE id = $1`, itemID); err != nil {
				return fmt.Errorf("metrics: flag deleted item: %w", err)
			}
		}
		return nil
	}
	if found && version == it.EditVersion && !force {
		return nil
	}
	edited := found && version != it.EditVersion
	digest := sha256.Sum256([]byte(it.Text))

	if !found || status == itemDuplicate {
		var dup bool
		if err := tx.QueryRow(ctx, `
			SELECT EXISTS (SELECT 1 FROM metrics.raw_items WHERE source_id = $1 AND digest = $2 AND external_ref <> $3
				AND status <> 'duplicate' AND received_at BETWEEN $4 AND $5)`,
			st.ref.ID, digest[:], it.Ref, it.At.Add(-duplicateWindow), it.At.Add(duplicateWindow)).Scan(&dup); err != nil {
			return fmt.Errorf("metrics: duplicate check: %w", err)
		}
		if dup {
			_, err := st.saveItem(ctx, tx, it, digest[:], itemDuplicate, "", nil)
			return err
		}
	}

	_, res, reads := readAll(st.templates, it.Text, it.At)
	errWord := ""
	if res.Status == reader.StatusUnmatched {
		errWord = errMissingAnchors
	}
	var points []newPoint
	for _, r := range reads {
		got, convertible := st.pointsOf(r.id, r.res, it.At)
		points = append(points, got...)
		if !convertible {
			errWord = errUnitMismatch
		}
	}
	itemID, err = st.saveItem(ctx, tx, it, digest[:], res.Status, errWord, res.Missing)
	if err != nil {
		return err
	}
	if err := st.writePoints(ctx, tx, itemID, it.Seq, points, found, edited); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `
		UPDATE metrics.sources SET last_item_at = greatest(coalesce(last_item_at, $2), $2) WHERE id = $1`, st.ref.ID, it.At); err != nil {
		return fmt.Errorf("metrics: source last item: %w", err)
	}
	return nil
}

// saveItem writes the raw item of it (references only) and returns its id.
func (st *sourceState) saveItem(ctx context.Context, tx pgx.Tx, it Item, digest []byte, status, errWord string, missing []string) (int64, error) {
	if missing == nil {
		missing = []string{}
	}
	if len(missing) > 50 {
		missing = missing[:50]
	}
	var chatID, seq *int64
	if it.ChatID != 0 {
		chatID, seq = &it.ChatID, &it.Seq
	}
	var id int64
	if err := tx.QueryRow(ctx, `
		INSERT INTO metrics.raw_items (source_id, external_ref, received_at, digest, status, error, chat_id, seq, edit_version, missing_anchors)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
		ON CONFLICT (source_id, external_ref) DO UPDATE SET received_at = EXCLUDED.received_at, digest = EXCLUDED.digest,
			status = EXCLUDED.status, error = EXCLUDED.error, edit_version = EXCLUDED.edit_version, missing_anchors = EXCLUDED.missing_anchors
		RETURNING id`,
		st.ref.ID, it.Ref, it.At, digest, status, errWord, chatID, seq, it.EditVersion, missing).Scan(&id); err != nil {
		return 0, fmt.Errorf("metrics: save raw item: %w", err)
	}
	return id, nil
}

// writePoints stores the values of an item (see the comment at the top).
// reread: the item was read before; edited: at another version.
func (st *sourceState) writePoints(ctx context.Context, tx pgx.Tx, itemID, seq int64, points []newPoint, reread, edited bool) error {
	kept := map[int64]bool{}
	touched := map[int64][]time.Time{}
	for _, p := range points {
		touched[p.metricID] = append(touched[p.metricID], p.start)
		var pointID int64
		var old string
		var owner *int64
		var manual bool
		if err := clearFilled(ctx, tx, p.metricID, st.ref.ID, p.start); err != nil {
			return err
		}
		err := tx.QueryRow(ctx, `
			SELECT id, value::text, raw_item_id, manual FROM metrics.points
			WHERE metric_id = $1 AND source_id = $2 AND period_start = $3 FOR UPDATE`,
			p.metricID, st.ref.ID, p.start).Scan(&pointID, &old, &owner, &manual)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			if err := tx.QueryRow(ctx, `
				INSERT INTO metrics.points (metric_id, source_id, raw_item_id, period_start, value) VALUES ($1, $2, $3, $4, $5::text::numeric)
				RETURNING id`, p.metricID, st.ref.ID, itemID, p.start, p.value).Scan(&pointID); err != nil {
				return fmt.Errorf("metrics: write value: %w", err)
			}
			kept[pointID] = true
			continue
		case err != nil:
			return fmt.Errorf("metrics: load value: %w", err)
		case manual:
			continue
		}
		mine := owner != nil && *owner == itemID
		if !mine && owner != nil {
			var ownerSeq int64
			if err := tx.QueryRow(ctx, `SELECT coalesce(seq, 0) FROM metrics.raw_items WHERE id = $1`, *owner).Scan(&ownerSeq); err != nil {
				return fmt.Errorf("metrics: load value item: %w", err)
			}
			if ownerSeq > seq {
				continue // a newer message holds this period
			}
		}
		kept[pointID] = true
		tag, err := tx.Exec(ctx, `
			UPDATE metrics.points SET value = $2::text::numeric, raw_item_id = $3, read_at = now()
			WHERE id = $1 AND (value <> $2::text::numeric OR raw_item_id IS DISTINCT FROM $3)`, pointID, p.value, itemID)
		if err != nil {
			return fmt.Errorf("metrics: write value: %w", err)
		}
		if mine && edited && tag.RowsAffected() > 0 {
			if _, err := tx.Exec(ctx, `
				INSERT INTO metrics.point_edits (point_id, old_value, new_value, edited_by_source) VALUES ($1, $2::text::numeric, $3::text::numeric, $4)`,
				pointID, old, p.value, st.ref.ID); err != nil {
				return fmt.Errorf("metrics: record edit: %w", err)
			}
		}
	}
	if reread {
		// Values the item held and no longer does go (a manual value stays).
		keep := make([]int64, 0, len(kept))
		for id := range kept {
			keep = append(keep, id)
		}
		rows, err := tx.Query(ctx, `
			DELETE FROM metrics.points WHERE raw_item_id = $1 AND NOT manual AND NOT (id = ANY($2))
			RETURNING metric_id, period_start`, itemID, keep)
		if err != nil {
			return fmt.Errorf("metrics: drop stale values: %w", err)
		}
		for rows.Next() {
			var metricID int64
			var start time.Time
			if err := rows.Scan(&metricID, &start); err != nil {
				rows.Close()
				return fmt.Errorf("metrics: drop stale values: %w", err)
			}
			touched[metricID] = append(touched[metricID], start)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return fmt.Errorf("metrics: drop stale values: %w", err)
		}
	}
	for metricID, starts := range touched {
		if err := refreshConflicts(ctx, tx, metricID, starts); err != nil {
			return err
		}
		if err := refreshFills(ctx, tx, metricID); err != nil {
			return err
		}
	}
	return nil
}
