package replyassist

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

// Caps warned of (reply_cap_warnings.cap).
const (
	capDaily = "daily"
	capOpus  = "opus"
)

// capPercents are the levels warned of, lowest first.
var capPercents = []int{80, 100}

// capLevel is a level of a cap the day's runs reached.
type capLevel struct {
	Cap     string
	Percent int
}

// reachedPercents lists the levels of capPercents that runs reached of cap
// (none for a cap of 0).
func reachedPercents(runs, limit int) []int {
	var out []int
	for _, p := range capPercents {
		if limit > 0 && runs > 0 && runs*100 >= limit*p {
			out = append(out, p)
		}
	}
	return out
}

// ownerUsage is an owner's runs of the day with their caps and the levels
// they were warned of already ("cap:percent").
type ownerUsage struct {
	Owner  int64
	Usage  usage
	Warned []string
}

// WarnCaps writes each owner who reached 80% or 100% of their daily cap or
// of their strong-model cap today (Asia/Saigon) one message per level, once
// a day: reply_cap_warnings remembers what was sent. When a pass finds two
// levels of a cap reached at once (a cap lowered), it names the higher.
func (r *Reminders) WarnCaps(ctx context.Context) error {
	if r.deps.Chats.SystemBot() == 0 {
		return nil
	}
	day := r.s.today()
	if _, err := r.s.pool.Exec(ctx, `DELETE FROM reply_cap_warnings WHERE day < $1::date - 1`, day); err != nil {
		return fmt.Errorf("replyassist: prune cap warnings: %w", err)
	}
	rows, err := r.s.pool.Query(ctx, `
		SELECT r.owner_id, coalesce(p.reply_daily_cap, $3), coalesce(p.reply_opus_cap, $4), count(*), count(*) FILTER (WHERE r.opus),
			array(SELECT w.cap || ':' || w.percent FROM reply_cap_warnings w WHERE w.owner_id = r.owner_id AND w.day = $2)
		FROM reply_analysis_runs r
		JOIN users u ON u.id = r.owner_id AND u.tenant_id = $1 AND u.deleted_at IS NULL
		LEFT JOIN advisor_profiles p ON p.user_id = r.owner_id
		WHERE r.day = $2
		GROUP BY r.owner_id, p.reply_daily_cap, p.reply_opus_cap
		ORDER BY r.owner_id`, r.s.tenantID, day, DefaultDailyCap, DefaultOpusCap)
	if err != nil {
		return fmt.Errorf("replyassist: cap usage: %w", err)
	}
	owners, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (ownerUsage, error) {
		var o ownerUsage
		err := row.Scan(&o.Owner, &o.Usage.DailyCap, &o.Usage.OpusCap, &o.Usage.Runs, &o.Usage.OpusRuns, &o.Warned)
		return o, err
	})
	if err != nil {
		return fmt.Errorf("replyassist: cap usage: %w", err)
	}
	for _, o := range owners {
		levels := newCapLevels(o)
		if len(levels) == 0 {
			continue
		}
		// One owner's failure does not hold back the others.
		if err := r.warnOwner(ctx, o, levels); err != nil {
			if ctx.Err() != nil {
				return err
			}
			r.s.logger.Warn("replyassist: cap warning failed", "user_id", o.Owner, "err", err)
		}
	}
	return nil
}

// newCapLevels lists the levels o reached and was not warned of today.
func newCapLevels(o ownerUsage) []capLevel {
	var out []capLevel
	add := func(name string, runs, limit int) {
		for _, p := range reachedPercents(runs, limit) {
			if !slices.Contains(o.Warned, fmt.Sprintf("%s:%d", name, p)) {
				out = append(out, capLevel{Cap: name, Percent: p})
			}
		}
	}
	add(capDaily, o.Usage.Runs, o.Usage.DailyCap)
	add(capOpus, o.Usage.OpusRuns, o.Usage.OpusCap)
	return out
}

// warnOwner records the levels and writes the message in the same
// transaction: a failed send leaves them for the next pass, and a level
// another process recorded first is not sent twice.
func (r *Reminders) warnOwner(ctx context.Context, o ownerUsage, levels []capLevel) error {
	day := r.s.today()
	return pgx.BeginFunc(ctx, r.s.pool, func(tx pgx.Tx) error {
		var fresh []capLevel
		for _, l := range levels {
			tag, err := tx.Exec(ctx, `
				INSERT INTO reply_cap_warnings (owner_id, day, cap, percent) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
				o.Owner, day, l.Cap, l.Percent)
			if err != nil {
				return fmt.Errorf("replyassist: record cap warning: %w", err)
			}
			if tag.RowsAffected() > 0 {
				fresh = append(fresh, l)
			}
		}
		if len(fresh) == 0 {
			return nil
		}
		c, err := r.copyFor(ctx, o.Owner)
		if err != nil {
			return err
		}
		cause := "cap"
		for _, l := range fresh {
			cause += fmt.Sprintf(":%s:%d", l.Cap, l.Percent)
		}
		_, err = r.deliver(ctx, o.Owner, capText(c, o.Usage, fresh), noticeRandomID(cause, o.Owner, day.Unix()))
		return err
	})
}

// capText is the warning of the levels, the highest of each cap.
func capText(c reminderCopy, u usage, levels []capLevel) string {
	top := map[string]int{}
	for _, l := range levels {
		top[l.Cap] = max(top[l.Cap], l.Percent)
	}
	var lines []string
	if p, ok := top[capDaily]; ok {
		if p >= 100 {
			lines = append(lines, fmt.Sprintf(c.dailyFull, u.DailyCap))
		} else {
			lines = append(lines, fmt.Sprintf(c.dailyNear, u.Runs, u.DailyCap, p))
		}
	}
	if p, ok := top[capOpus]; ok {
		if p >= 100 {
			lines = append(lines, fmt.Sprintf(c.opusFull, u.OpusCap))
		} else {
			lines = append(lines, fmt.Sprintf(c.opusNear, u.OpusRuns, u.OpusCap, p))
		}
	}
	return strings.Join(lines, "\n")
}
