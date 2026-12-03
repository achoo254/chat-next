package metrics

// A daily summed metric can fill the days it has no value for from a
// running total of the month (metrics.fill_from): a report sent once a
// week, or on the first of a month, often carries only the total. The
// value of such a day is that total minus the total before it, which is
// the last total of the month plus the daily values since (zero at the
// start of a month). Filled values are stored as points marked derived,
// under the source and message of the total they come from, so every view
// reads them like the others; they are rebuilt whenever either metric
// changes, and a value read or typed for the same day takes their place.
//
// Reports do not always agree with themselves: the daily values of a month
// may not add up to its running total. A third metric can show that gap
// (metrics.gap_of, naming the daily metric): on each day the total has a
// value, the daily values of the month so far (filled days included) minus
// the total. Its values are derived points too, rebuilt with the fills.

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
)

// dayValue is the value shown for one day of a metric, with where it came
// from (for a running total, the source and message a filled day cites).
type dayValue struct {
	start     time.Time
	value     *big.Rat
	sourceID  int64
	rawItemID int64
}

// fillDays works out the filled days from the daily values (by day start)
// and the running totals: one value for every day holding a total and no
// daily value, in day order.
func fillDays(daily map[time.Time]*big.Rat, totals []dayValue) []dayValue {
	byDay := map[time.Time]dayValue{}
	days := make([]time.Time, 0, len(daily)+len(totals))
	for d := range daily {
		days = append(days, d)
	}
	for _, t := range totals {
		if _, ok := daily[t.start]; !ok {
			days = append(days, t.start)
		}
		byDay[t.start] = t
	}
	sort.Slice(days, func(i, j int) bool { return days[i].Before(days[j]) })
	var out []dayValue
	running := new(big.Rat)
	month := ""
	for _, d := range days {
		if m := d.In(saigon).Format("2006-01"); m != month {
			month, running = m, new(big.Rat)
		}
		total, hasTotal := byDay[d]
		if v, ok := daily[d]; ok {
			running.Add(running, v)
			if hasTotal {
				// The report's own total wins over the sum so far.
				running.Set(total.value)
			}
			continue
		}
		fill := total
		fill.value = new(big.Rat).Sub(total.value, running)
		out = append(out, fill)
		running.Set(total.value)
	}
	return out
}

// gapDays works out, for every day holding a running total, the daily
// values of its month up to that day minus the total, in day order.
func gapDays(daily map[time.Time]*big.Rat, totals []dayValue) []dayValue {
	days := make([]time.Time, 0, len(daily))
	for d := range daily {
		days = append(days, d)
	}
	sort.Slice(days, func(i, j int) bool { return days[i].Before(days[j]) })
	sorted := append([]dayValue(nil), totals...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].start.Before(sorted[j].start) })
	var out []dayValue
	sum := new(big.Rat)
	month, next := "", 0
	for _, t := range sorted {
		m := t.start.In(saigon).Format("2006-01")
		if m != month {
			month, sum = m, new(big.Rat)
			// Skip the daily values of earlier months.
			for next < len(days) && days[next].In(saigon).Format("2006-01") < m {
				next++
			}
		}
		for next < len(days) && !days[next].After(t.start) {
			sum.Add(sum, daily[days[next]])
			next++
		}
		gap := t
		gap.value = new(big.Rat).Sub(sum, t.value)
		out = append(out, gap)
	}
	return out
}

// refreshFills rebuilds the filled days of every metric filling from
// metricID, and of metricID itself when it fills from another one, with
// the gaps shown for them: call it whenever the values of metricID changed.
func refreshFills(ctx context.Context, q querier, metricID int64) error {
	rows, err := q.Query(ctx, `
		SELECT id FROM metrics.metrics WHERE fill_from = $1 OR (id = $1 AND fill_from IS NOT NULL)
		UNION SELECT gap_of FROM metrics.metrics WHERE id = $1 AND gap_of IS NOT NULL`, metricID)
	if err != nil {
		return fmt.Errorf("metrics: metrics to fill: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return fmt.Errorf("metrics: metrics to fill: %w", err)
	}
	for _, id := range ids {
		if err := fillMetric(ctx, q, id); err != nil {
			return err
		}
	}
	return nil
}

// fillMetric rebuilds the filled days of one metric and the gaps shown for
// it. Only a daily summed metric fills, and only from a daily metric holding
// its last value (a running total); otherwise its filled days and gaps just
// go.
func fillMetric(ctx context.Context, q querier, id int64) error {
	if _, err := q.Exec(ctx, `DELETE FROM metrics.points WHERE metric_id = $1 AND derived`, id); err != nil {
		return fmt.Errorf("metrics: drop filled days: %w", err)
	}
	gapRows, err := q.Query(ctx, `SELECT id FROM metrics.metrics WHERE gap_of = $1 AND period = 'day' AND aggregate = 'last'`, id)
	if err != nil {
		return fmt.Errorf("metrics: gap metrics: %w", err)
	}
	gapIDs, err := pgx.CollectRows(gapRows, pgx.RowTo[int64])
	if err != nil {
		return fmt.Errorf("metrics: gap metrics: %w", err)
	}
	for _, g := range gapIDs {
		if _, err := q.Exec(ctx, `DELETE FROM metrics.points WHERE metric_id = $1 AND derived`, g); err != nil {
			return fmt.Errorf("metrics: drop gaps: %w", err)
		}
	}
	var period, aggregate, fromPeriod, fromAggregate string
	var from int64
	err = q.QueryRow(ctx, `
		SELECT m.period, m.aggregate, f.id, f.period, f.aggregate
		FROM metrics.metrics m JOIN metrics.metrics f ON f.id = m.fill_from WHERE m.id = $1`, id).
		Scan(&period, &aggregate, &from, &fromPeriod, &fromAggregate)
	if errors.Is(err, pgx.ErrNoRows) {
		return refreshAll(ctx, q, id, gapIDs)
	}
	if err != nil {
		return fmt.Errorf("metrics: load fill: %w", err)
	}
	if period != "day" || aggregate != "sum" || fromPeriod != "day" || fromAggregate != "last" {
		return refreshAll(ctx, q, id, gapIDs)
	}
	daily, err := shownDays(ctx, q, id)
	if err != nil {
		return err
	}
	totals, err := shownDays(ctx, q, from)
	if err != nil {
		return err
	}
	values := make(map[time.Time]*big.Rat, len(daily))
	for _, d := range daily {
		values[d.start] = d.value
	}
	fills := fillDays(values, totals)
	if err := insertDerived(ctx, q, id, fills); err != nil {
		return err
	}
	if len(gapIDs) > 0 {
		for _, f := range fills {
			values[f.start] = f.value
		}
		gaps := gapDays(values, totals)
		for _, g := range gapIDs {
			if err := insertDerived(ctx, q, g, gaps); err != nil {
				return err
			}
		}
	}
	return refreshAll(ctx, q, id, gapIDs)
}

// insertDerived stores worked-out values of a metric, each under the source
// and message of the total it comes from. A day the metric already holds a
// value read or typed for keeps that value.
func insertDerived(ctx context.Context, q querier, metricID int64, values []dayValue) error {
	for _, v := range values {
		var raw *int64
		if v.rawItemID != 0 {
			raw = &v.rawItemID
		}
		if _, err := q.Exec(ctx, `
			INSERT INTO metrics.points (metric_id, source_id, raw_item_id, period_start, value, derived)
			VALUES ($1, $2, $3, $4, $5::text::numeric, true)
			ON CONFLICT (metric_id, source_id, period_start) DO NOTHING`, metricID, v.sourceID, raw, v.start, formatRat(v.value)); err != nil {
			return fmt.Errorf("metrics: write worked-out value: %w", err)
		}
	}
	return nil
}

// refreshAll recomputes the conflicts of a metric and of its gap metrics.
func refreshAll(ctx context.Context, q querier, id int64, gapIDs []int64) error {
	for _, m := range append([]int64{id}, gapIDs...) {
		if err := refreshConflicts(ctx, q, m, nil); err != nil {
			return err
		}
	}
	return nil
}

// shownDays loads the values of a metric that were read or typed (not
// filled), one per day: a typed value first, then the one read last.
func shownDays(ctx context.Context, q querier, metricID int64) ([]dayValue, error) {
	rows, err := q.Query(ctx, `
		SELECT DISTINCT ON (period_start) period_start, value::text, source_id, coalesce(raw_item_id, 0)
		FROM metrics.points WHERE metric_id = $1 AND NOT derived
		ORDER BY period_start, manual DESC, read_at DESC, id DESC`, metricID)
	if err != nil {
		return nil, fmt.Errorf("metrics: load values to fill: %w", err)
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (dayValue, error) {
		var d dayValue
		var text string
		if err := r.Scan(&d.start, &text, &d.sourceID, &d.rawItemID); err != nil {
			return d, fmt.Errorf("metrics: load values to fill: %w", err)
		}
		d.value = mustRat(text)
		return d, nil
	})
}

// clearFilled removes the filled value of a day of a metric from a source,
// so a value read or typed can take its place.
func clearFilled(ctx context.Context, q querier, metricID, sourceID int64, start time.Time) error {
	if _, err := q.Exec(ctx, `
		DELETE FROM metrics.points WHERE metric_id = $1 AND source_id = $2 AND period_start = $3 AND derived`,
		metricID, sourceID, start); err != nil {
		return fmt.Errorf("metrics: clear filled day: %w", err)
	}
	return nil
}
