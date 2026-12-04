// When the machine analyses a metric board (ADR 0036): the week just ended
// every Monday from 07:00 and the month just ended every 1st from 07:00,
// days in Asia/Saigon as the board's periods are, for the boards whose
// settings ask for it. A machine that was off then runs it when it is back
// within CATCH_UP_DAYS; later, that period is skipped (a stale analysis
// helps nobody). «Phân tích lại ngay» (the owner's request, newer than the
// last analysis written) runs the week just ended again, or the month for
// a board that only wants months. Pure: what was done comes from the server
// (ListMetricsAnalysisJobs), which also keeps one analysis per period.

export type AnalysisKind = "week" | "month";

/** A board as ListMetricsAnalysisJobs answers it; times in Unix ms (0 none), days YYYY-MM-DD ("" none). */
export interface JobBoard {
	boardId: number;
	name: string;
	weekly: boolean;
	monthly: boolean;
	requestedAt: number;
	lastWeekStart: string;
	lastMonthStart: string;
	lastWrittenAt: number;
}

/** One analysis to run. */
export interface AnalysisJob {
	boardId: number;
	boardName: string;
	kind: AnalysisKind;
	/** The period analysed and the one before it, first and last days, YYYY-MM-DD. */
	periodStart: string;
	periodEnd: string;
	previousStart: string;
	previousEnd: string;
	/** The owner asked for it now. */
	requested: boolean;
}

/** The hour (Asia/Saigon) from which the period just ended is analysed. */
export const RUN_HOUR = 7;
/** A run missed while the machine was off is made up for this long. */
export const CATCH_UP_DAYS = 3;

const SAIGON_OFFSET_MS = 7 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/** A calendar day (Asia/Saigon). */
interface Day {
	y: number;
	m: number;
	d: number;
}

function dayOf(ms: number): Day {
	const t = new Date(ms + SAIGON_OFFSET_MS);
	return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

/** Unix ms of `hour`:00 of a day in Asia/Saigon (day may overflow, as Date.UTC allows). */
function at(day: Day, hour = 0): number {
	return Date.UTC(day.y, day.m - 1, day.d, hour) - SAIGON_OFFSET_MS;
}

function text(day: Day): string {
	return `${String(day.y).padStart(4, "0")}-${String(day.m).padStart(2, "0")}-${String(day.d).padStart(2, "0")}`;
}

function shift(day: Day, days: number): Day {
	return dayOf(at(day) + days * DAY_MS);
}

/** The week (Monday to Sunday) or month just ended at `now`, and the one before it. */
export function periodJustEnded(kind: AnalysisKind, now: number): Omit<AnalysisJob, "boardId" | "boardName" | "requested"> & { opensAt: number } {
	const today = dayOf(now);
	if (kind === "week") {
		const weekday = new Date(at(today) + SAIGON_OFFSET_MS).getUTCDay();
		const monday = shift(today, -((weekday + 6) % 7));
		const start = shift(monday, -7);
		return {
			kind,
			periodStart: text(start),
			periodEnd: text(shift(monday, -1)),
			previousStart: text(shift(start, -7)),
			previousEnd: text(shift(start, -1)),
			opensAt: at(monday, RUN_HOUR),
		};
	}
	const first: Day = { y: today.y, m: today.m, d: 1 };
	const start = dayOf(at({ y: today.y, m: today.m - 1, d: 1 }));
	const before = dayOf(at({ y: today.y, m: today.m - 2, d: 1 }));
	return {
		kind,
		periodStart: text(start),
		periodEnd: text(shift(first, -1)),
		previousStart: text(before),
		previousEnd: text(shift(start, -1)),
		opensAt: at(first, RUN_HOUR),
	};
}

/** The analyses due at `now` for `boards`, the oldest kind (week) first. */
export function dueJobs(boards: readonly JobBoard[], now: number): AnalysisJob[] {
	const out: AnalysisJob[] = [];
	for (const b of boards) {
		const due = (kind: AnalysisKind, requested: boolean): void => {
			const { opensAt, ...period } = periodJustEnded(kind, now);
			const last = kind === "week" ? b.lastWeekStart : b.lastMonthStart;
			const scheduled = (kind === "week" ? b.weekly : b.monthly) && now >= opensAt && now < opensAt + CATCH_UP_DAYS * DAY_MS && last < period.periodStart;
			if (!scheduled && !requested) return;
			const job = { ...period, boardId: b.boardId, boardName: b.name, requested };
			const same = out.find((j) => j.boardId === b.boardId && j.kind === kind);
			if (same) same.requested ||= requested;
			else out.push(job);
		};
		due("week", false);
		due("month", false);
		// A request newer than the last analysis written, made at most CATCH_UP_DAYS ago.
		if (b.requestedAt > b.lastWrittenAt && now - b.requestedAt < CATCH_UP_DAYS * DAY_MS) {
			due(b.weekly || !b.monthly ? "week" : "month", true);
		}
	}
	return out;
}
