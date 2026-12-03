// Useful work per 10% of 7-day plan usage, every account added up, a
// repository's share of the usage by its share of the cost.
import { describe, expect, it } from "vitest";
import { type QuotaReading, quotaUsed, spanWork } from "../src/usage-work.ts";

const H = 3_600_000;
const W1 = 1_000 * H; // window 1 resets here
const W2 = 1_168 * H;
const q = (profile: string, at: number, utilization: number, resetsAt: number): QuotaReading => ({ profile, at, sevenDay: { utilization, resetsAt } });

describe("plan usage of a span", () => {
  it("adds the rises of each account from the last reading before the span, a new window from 0", () => {
    const readings = [q("a", 0, 10, W1), q("a", 10 * H, 30, W1), q("a", 20 * H, 50, W1), q("a", 30 * H, 5, W2), q("a", 40 * H, 25, W2), q("b", 15 * H, 40, W1), q("b", 25 * H, 90, W1)];
    // From 5h: a rises 20 + 20 + 5 + 20 = 65; b's first reading only sets its base, then +50.
    expect(quotaUsed(readings, 5 * H, 50 * H)).toBe(115);
    // A span after every reading: nothing.
    expect(quotaUsed(readings, 50 * H, 60 * H)).toBe(0);
    // Readings without a 7-day window are left out.
    expect(quotaUsed([{ profile: "a", at: 1 }, q("a", 2, 10, W1)], 0, 10)).toBe(0);
  });

  it("keeps one window when its reset time drifts by milliseconds and counts a lagging reading once", () => {
    // Two sources read in turn: the reset time drifts under a second and one reads a point behind.
    const readings = [q("a", 0, 29, W1 + 196), q("a", H, 30, W1 + 805), q("a", 2 * H, 29, W1 + 692), q("a", 3 * H, 31, W1 + 442), q("a", 4 * H, 33, W1 + 59)];
    expect(quotaUsed(readings, 0, 10 * H)).toBe(4);
  });
});

describe("work of a span", () => {
  it("useful per 10%, overall and by repository by its share of the cost", () => {
    const work = [
      { repoKey: "r1", day: "2026-11-30", aiCommits: 5, useful: 4, reverted: 1, reworked: 1, ciChecked: true },
      { repoKey: "r2", day: "2026-12-01", aiCommits: 2, useful: 2, reverted: 0, reworked: 0, ciChecked: false },
      { repoKey: "r1", day: "2026-12-09", aiCommits: 9, useful: 9, reverted: 0, reworked: 0, ciChecked: true },
    ];
    const spend = [
      { repoKey: "r1", day: "2026-11-30", costUsd: 30, mainTurns: 10 },
      { repoKey: "r2", day: "2026-12-01", costUsd: 10, mainTurns: 10 },
    ];
    const quota = [q("a", 0, 0, W1), q("a", 10 * H, 40, W1)];
    const w = spanWork(work, spend, quota, "2026-11-30", "2026-12-06", 1, 100 * H);
    expect(w).toMatchObject({ aiCommits: 7, useful: 6, reverted: 1, reworked: 1, ciChecked: false, quotaPercent: 40, per10: 1.5 });
    expect(w.repos.map((r) => [r.repoKey, r.useful, r.quotaPercent, r.per10])).toEqual([
      ["r1", 4, 30, 4 / 3],
      ["r2", 2, 10, 2],
    ]);
    // Under 1% of usage: no ratio.
    expect(spanWork(work, spend, [], "2026-11-30", "2026-12-06", 1, 100 * H).per10).toBeUndefined();
  });
});
