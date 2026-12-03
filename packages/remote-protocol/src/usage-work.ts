// The headline of the "Hiệu quả" page and the weekly digest: useful work on
// main per 10% of 7-day plan usage. B (the agent, for the digest) and A (the
// page) both work it out here, from the same report rows.
//
// Plan usage of a span: for each AI account, the rises of its 7-day window
// between consecutive readings (a reading in a new window counts from 0),
// starting from the last reading before the span; then the accounts added
// up, so two accounts each using 50% make 100%. A repository's share of it
// is its share of the span's cost at API prices (of its main-session calls
// when no price is known).

/** A plan usage reading of one AI account (`profile`). */
export type QuotaReading = { profile: string; at: number; sevenDay?: { utilization: number; resetsAt: number } };
/** One repository's work on main on a day. */
export type WorkRow = { repoKey: string; day: string; aiCommits: number; useful: number; reverted: number; reworked: number; ciChecked: boolean };
/** One repository's spending on a day: cost at API prices and main-session calls. */
export type SpendRow = { repoKey: string; day: string; costUsd: number; mainTurns: number };

export type WorkTotals = { aiCommits: number; useful: number; reverted: number; reworked: number; ciChecked: boolean };
export type RepoWork = WorkTotals & { repoKey: string; quotaPercent: number; per10: number | undefined };
export type SpanWork = WorkTotals & {
  /** Percent of 7-day plan usage over the span, every account added up. */
  quotaPercent: number;
  /** Useful work per 10% of plan usage; undefined below 1% of usage. */
  per10: number | undefined;
  /** By repository, most useful first. */
  repos: RepoWork[];
};

/** Below this much plan usage the ratio says nothing. */
const MIN_QUOTA_PERCENT = 1;

const per10Of = (useful: number, quotaPercent: number) => (quotaPercent >= MIN_QUOTA_PERCENT ? (10 * useful) / quotaPercent : undefined);

/** The reset time of one window drifts a little between readings; a new window resets days later. */
const RESET_JITTER_MS = 3_600_000;

function sameWindow(a: number, b: number): boolean {
  return Math.abs(a - b) < RESET_JITTER_MS;
}

/** Percent of 7-day plan usage spent in [from, to) (Unix ms), every account added up. */
export function quotaUsed(readings: readonly QuotaReading[], from: number, to: number): number {
  const byProfile = new Map<string, QuotaReading[]>();
  for (const r of readings) {
    if (!r.sevenDay || r.at >= to) continue;
    const list = byProfile.get(r.profile);
    if (list) list.push(r);
    else byProfile.set(r.profile, [r]);
  }
  let total = 0;
  for (const list of byProfile.values()) {
    list.sort((a, b) => a.at - b.at);
    // Usage only rises within a window, but two sources read it in turn and may lag a point:
    // count the rises of the window's peak, not of each reading.
    let resetsAt: number | undefined;
    let peak = 0;
    for (const r of list) {
      const w = r.sevenDay;
      if (!w) continue;
      if (resetsAt === undefined) {
        // An account's first reading ever has nothing to rise from: it only sets the base.
        resetsAt = w.resetsAt;
        peak = w.utilization;
        continue;
      }
      if (!sameWindow(resetsAt, w.resetsAt)) {
        resetsAt = w.resetsAt;
        peak = 0;
      }
      if (w.utilization > peak) {
        if (r.at >= from) total += w.utilization - peak;
        peak = w.utilization;
      }
    }
  }
  return total;
}

function totals(rows: readonly WorkRow[]): WorkTotals {
  const t: WorkTotals = { aiCommits: 0, useful: 0, reverted: 0, reworked: 0, ciChecked: rows.length > 0 };
  for (const r of rows) {
    t.aiCommits += r.aiCommits;
    t.useful += r.useful;
    t.reverted += r.reverted;
    t.reworked += r.reworked;
    if (!r.ciChecked) t.ciChecked = false;
  }
  return t;
}

/** The work of the days [fromDay, toDay] (YYYY-MM-DD), whose span is [from, to) in Unix ms. */
export function spanWork(work: readonly WorkRow[], spend: readonly SpendRow[], quota: readonly QuotaReading[], fromDay: string, toDay: string, from: number, to: number): SpanWork {
  const inSpan = <T extends { day: string }>(r: T) => r.day >= fromDay && r.day <= toDay;
  const rows = work.filter(inSpan);
  const spent = spend.filter(inSpan);
  const quotaPercent = quotaUsed(quota, from, to);
  const cost = spent.reduce((s, r) => s + r.costUsd, 0);
  const turns = spent.reduce((s, r) => s + r.mainTurns, 0);
  const shareOf = (repoKey: string) => {
    const mine = spent.filter((r) => r.repoKey === repoKey);
    if (cost > 0) return mine.reduce((s, r) => s + r.costUsd, 0) / cost;
    return turns > 0 ? mine.reduce((s, r) => s + r.mainTurns, 0) / turns : 0;
  };
  const keys = [...new Set(rows.map((r) => r.repoKey))];
  const repos = keys
    .map((repoKey): RepoWork => {
      const t = totals(rows.filter((r) => r.repoKey === repoKey));
      const q = quotaPercent * shareOf(repoKey);
      return { ...t, repoKey, quotaPercent: q, per10: per10Of(t.useful, q) };
    })
    .sort((a, b) => b.useful - a.useful || a.repoKey.localeCompare(b.repoKey));
  const t = totals(rows);
  return { ...t, quotaPercent, per10: per10Of(t.useful, quotaPercent), repos };
}
