// The page's headline (decided by the owner, 03/12/2026): useful work on
// main per 10% of 7-day plan usage over the last 7 days against the 7 days
// before, worked out by the formula the weekly digest uses
// (@achoo254/chat-remote-protocol usage-work.ts). Null for a machine that
// does not read the work (before tunelo 3.59.0).
import { type QuotaReading, type SpanWork, type SpendRow, spanWork } from "@achoo254/chat-remote-protocol";
import type { UsageReport } from "@achoo254/chat-proto/remote/remote";
import { shiftDay } from "./usage-summary.ts";

export interface WeekWork {
	readonly week: SpanWork;
	readonly before: SpanWork;
}

const startOf = (day: string): number => {
	const [y = 0, m = 1, d = 1] = day.split("-").map(Number);
	return new Date(y, m - 1, d).getTime();
};

/** The work of the 7 days ending `today` and of the 7 before, for every repository or one (`repoKey`). */
export function weekWorkOf(report: UsageReport, repoKey: string, today: string): WeekWork | null {
	if (!report.workRead) return null;
	const work = report.work.map((w) => ({ repoKey: w.repoKey, day: w.day, aiCommits: w.aiCommits, useful: w.useful, reverted: w.reverted, reworked: w.reworked, ciChecked: w.ciChecked }));
	const spend = new Map<string, SpendRow>();
	for (const d of report.days) spend.set(`${d.repoKey}\u0000${d.day}`, { repoKey: d.repoKey, day: d.day, costUsd: 0, mainTurns: d.mainTurns });
	for (const m of report.modelDays) {
		const row = spend.get(`${m.repoKey}\u0000${m.day}`);
		if (row) row.costUsd += m.costUsd;
	}
	const quota: QuotaReading[] = report.quota.map((q) => ({
		profile: q.profileId,
		at: Number(q.at),
		...(q.sevenDay ? { sevenDay: { utilization: q.sevenDay.utilization, resetsAt: Number(q.sevenDay.resetsAt) } } : {}),
	}));
	const span = (first: string, last: string): SpanWork => {
		const all = spanWork(work, [...spend.values()], quota, first, last, startOf(first), startOf(shiftDay(last, 1)));
		if (repoKey === "") return all;
		const mine = all.repos.find((r) => r.repoKey === repoKey);
		return mine ? { ...mine, repos: [] } : { aiCommits: 0, useful: 0, reverted: 0, reworked: 0, ciChecked: false, quotaPercent: 0, per10: undefined, repos: [] };
	};
	return { week: span(shiftDay(today, -6), today), before: span(shiftDay(today, -13), shiftDay(today, -7)) };
}
