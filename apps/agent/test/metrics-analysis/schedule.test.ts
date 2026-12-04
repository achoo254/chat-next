// When a metric board is analysed: the week just ended from Monday 07:00
// and the month just ended from the 1st 07:00 (Asia/Saigon), made up for
// within 3 days by a machine that was off, never for a period the server
// has already, and at once when the owner asks.
import { describe, expect, test } from "vitest";
import { type JobBoard, dueJobs, periodJustEnded } from "../../src/metrics-analysis/schedule.ts";

/** Unix ms of a time in Asia/Saigon. */
const saigon = (y: number, m: number, d: number, h = 0, min = 0) => Date.UTC(y, m - 1, d, h - 7, min);

const board = (over: Partial<JobBoard> = {}): JobBoard => ({
	boardId: 4,
	name: "Bảng thử",
	weekly: true,
	monthly: true,
	requestedAt: 0,
	lastWeekStart: "",
	lastMonthStart: "",
	lastWrittenAt: 0,
	...over,
});

describe("the schedule", () => {
	test("names the week and the month just ended, with the ones before", () => {
		const week = periodJustEnded("week", saigon(2026, 12, 7, 8));
		expect(week).toMatchObject({ periodStart: "2026-11-30", periodEnd: "2026-12-06", previousStart: "2026-11-23", previousEnd: "2026-11-29" });
		expect(week.opensAt).toBe(saigon(2026, 12, 7, 7));
		const month = periodJustEnded("month", saigon(2027, 1, 1, 9));
		expect(month).toMatchObject({ periodStart: "2026-12-01", periodEnd: "2026-12-31", previousStart: "2026-11-01", previousEnd: "2026-11-30" });
		// Late on Sunday in Saigon is still the week before (UTC is a day behind it only before 07:00).
		expect(periodJustEnded("week", saigon(2026, 12, 6, 23, 30)).periodStart).toBe("2026-11-23");
	});

	test("runs the week from Monday 07:00, made up for within 3 days, never after", () => {
		expect(dueJobs([board()], saigon(2026, 12, 7, 6, 59))).toEqual([]);
		expect(dueJobs([board()], saigon(2026, 12, 7, 7)).map((j) => `${j.kind} ${j.periodStart}`)).toEqual(["week 2026-11-30"]);
		expect(dueJobs([board()], saigon(2026, 12, 10, 6, 59)).map((j) => j.kind)).toEqual(["week"]);
		expect(dueJobs([board()], saigon(2026, 12, 10, 7))).toEqual([]);
	});

	test("runs the month on the 1st, and the week too when both fall on one Monday", () => {
		const both = dueJobs([board()], saigon(2027, 3, 1, 8));
		expect(both.map((j) => `${j.kind} ${j.periodStart}`)).toEqual(["week 2027-02-22", "month 2027-02-01"]);
		expect(dueJobs([board({ monthly: false })], saigon(2027, 3, 1, 8)).map((j) => j.kind)).toEqual(["week"]);
		expect(dueJobs([board({ weekly: false, monthly: false })], saigon(2027, 3, 1, 8))).toEqual([]);
	});

	test("never runs a period the server has already", () => {
		const done = board({ lastWeekStart: "2026-11-30", lastMonthStart: "2026-11-01" });
		expect(dueJobs([done], saigon(2026, 12, 7, 8))).toEqual([]);
		expect(dueJobs([board({ lastWeekStart: "2026-11-23" })], saigon(2026, 12, 7, 8))).toHaveLength(1);
	});

	test("answers the owner's request at once, once", () => {
		const asked = board({ weekly: false, monthly: true, lastMonthStart: "2026-11-01", requestedAt: saigon(2026, 12, 3, 10), lastWrittenAt: saigon(2026, 12, 1, 8) });
		const jobs = dueJobs([asked], saigon(2026, 12, 3, 10, 5));
		expect(jobs).toEqual([expect.objectContaining({ kind: "month", periodStart: "2026-11-01", requested: true })]);
		// Answered: the newest analysis was written after the request.
		expect(dueJobs([{ ...asked, lastWrittenAt: saigon(2026, 12, 3, 10, 6) }], saigon(2026, 12, 3, 10, 7))).toEqual([]);
		// A week board asks for the week; a request older than 3 days is dropped.
		const week = board({ monthly: false, requestedAt: saigon(2026, 12, 3, 10) });
		expect(dueJobs([week], saigon(2026, 12, 3, 11)).map((j) => `${j.kind} ${j.periodStart} ${j.requested}`)).toEqual(["week 2026-11-23 true"]);
		expect(dueJobs([week], saigon(2026, 12, 6, 11))).toEqual([]);
		// On a Monday it marks the scheduled week instead of adding one.
		const monday = dueJobs([board({ monthly: false, requestedAt: saigon(2026, 12, 7, 7, 30) })], saigon(2026, 12, 7, 8));
		expect(monday).toEqual([expect.objectContaining({ kind: "week", periodStart: "2026-11-30", requested: true })]);
	});
});
