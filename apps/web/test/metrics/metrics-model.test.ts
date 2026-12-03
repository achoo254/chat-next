import { describe, expect, it } from "vitest";
import {
	cellName,
	changeTone,
	chartGeometry,
	cumulative,
	dayAfter,
	daysBetween,
	formatChange,
	formatDay,
	formatValue,
	moveItem,
	nearestPoint,
	nextFieldKey,
	parseDay,
	periodLabel,
	periodLength,
	periodRunning,
	periodStart,
	shiftPeriod,
	tickLabels,
	todayInSaigon,
	typedDecimal,
	valuePeriodLabel,
} from "../../src/metrics/metrics-model.ts";
import { viMetrics } from "../../src/metrics/copy-vi.ts";
import { parseMetricsView } from "../../src/metrics/metrics-paths.ts";

// Every number below is made up.

const day = (s: string) => {
	const d = parseDay(s);
	if (d === null) throw new Error(s);
	return d;
};

describe("periods", () => {
	it("knows a period still running (its comparisons run to the same day)", () => {
		const today = day("2026-12-03");
		expect(periodRunning("2026-12-01", "month", today)).toBe(true);
		expect(periodRunning("2026-11-01", "month", today)).toBe(false);
		expect(periodRunning("2026-10-01", "quarter", today)).toBe(true);
		expect(periodRunning("2026-11-30", "week", today)).toBe(true);
		expect(periodRunning("2026-11-23", "week", today)).toBe(false);
		expect(periodRunning("2026-12-03", "day", today)).toBe(true);
		expect(periodRunning("2026-12-02", "point", today)).toBe(false);
		expect(periodRunning("2027-01-01", "month", today)).toBe(false);
		expect(periodRunning("not a day", "month", today)).toBe(false);
	});

	it("starts weeks on Monday, months on the 1st, quarters on their first month", () => {
		expect(formatDay(periodStart(day("2026-11-25"), "week"))).toBe("2026-11-23");
		expect(formatDay(periodStart(day("2026-11-29"), "week"))).toBe("2026-11-23");
		expect(formatDay(periodStart(day("2026-11-25"), "month"))).toBe("2026-11-01");
		expect(formatDay(periodStart(day("2026-11-25"), "quarter"))).toBe("2026-10-01");
	});
	it("moves by whole periods, across years", () => {
		expect(formatDay(shiftPeriod(day("2026-12-15"), "month", 1))).toBe("2027-01-01");
		expect(formatDay(shiftPeriod(day("2026-01-15"), "quarter", -1))).toBe("2025-10-01");
		expect(formatDay(shiftPeriod(day("2026-11-25"), "week", -1))).toBe("2026-11-16");
		expect(formatDay(shiftPeriod(day("2026-03-01"), "day", -1))).toBe("2026-02-28");
	});
	it("counts days and the length of a period", () => {
		expect(daysBetween(day("2026-11-01"), day("2026-12-01"))).toBe(30);
		expect(periodLength("2026-02-01", "month")).toBe(28);
		expect(periodLength("2026-10-01", "quarter")).toBe(92);
	});
	it("takes today in Asia/Saigon", () => {
		expect(formatDay(todayInSaigon(new Date("2026-11-30T18:30:00Z")))).toBe("2026-12-01");
	});
});

describe("period labels", () => {
	const words = viMetrics.period;
	it("names the period holding a day", () => {
		expect(periodLabel(words, "day", { year: 2026, month: 12, day: 2 })).toBe("2/12/2026");
		expect(periodLabel(words, "week", { year: 2026, month: 12, day: 3 })).toBe("Tuần từ 30/11/2026");
		expect(periodLabel(words, "month", { year: 2026, month: 12, day: 2 })).toBe("Tháng 12/2026");
		expect(periodLabel(words, "quarter", { year: 2026, month: 11, day: 1 })).toBe("Quý 4/2026");
	});
	it("shows a week, month or quarter value as its period, a day or point value by its date", () => {
		const start = { year: 2026, month: 12, day: 1 };
		expect(valuePeriodLabel(words, "month", start)).toBe("Tháng 12/2026");
		expect(valuePeriodLabel(words, "quarter", { year: 2026, month: 10, day: 1 })).toBe("Quý 4/2026");
		expect(valuePeriodLabel(words, "week", { year: 2026, month: 11, day: 30 })).toBe("Tuần từ 30/11/2026");
		expect(valuePeriodLabel(words, "day", start)).toBeNull();
		expect(valuePeriodLabel(words, "point", start)).toBeNull();
	});
});

describe("formatting", () => {
	it("writes values in the locale with their unit", () => {
		expect(formatValue("1234.5", "tr", "vi")).toBe("1,23 tỷ");
		expect(formatValue("41", "%", "en")).toBe("41%");
		expect(formatValue("", "tr", "vi")).toBe("—");
	});
	it("shows a change after zero as new, never as infinity", () => {
		expect(formatChange({ available: true, isNew: true, percent: 0 }, "vi", "mới")).toBe("mới");
		expect(formatChange({ available: true, isNew: false, percent: 12.34 }, "en", "new")).toBe("+12.3%");
		expect(formatChange({ available: true, isNew: false, percent: -5 }, "en", "new")).toBe("-5%");
		expect(formatChange({ available: false, isNew: false, percent: 0 }, "en", "new")).toBe("");
		expect(changeTone({ available: true, isNew: false, percent: -5 })).toBe("down");
		expect(changeTone({ available: true, isNew: true, percent: 0 })).toBe("");
	});
	it("reads what was typed as a plain decimal", () => {
		expect(typedDecimal("1.234,5")).toBe("1234.5");
		expect(typedDecimal("12,5")).toBe("12.5");
		expect(typedDecimal(" -3.25 ")).toBe("-3.25");
		expect(typedDecimal("abc")).toBeNull();
		expect(typedDecimal("1e3")).toBeNull();
	});
});

describe("chart", () => {
	it("runs totals for a summed metric, keeps values for the last one", () => {
		const points = [
			{ periodStart: "2026-11-03", value: "20" },
			{ periodStart: "2026-11-01", value: "10" },
		];
		expect(cumulative(points, "2026-11-01", "sum")).toEqual([
			{ x: 0, y: 10 },
			{ x: 2, y: 30 },
		]);
		expect(cumulative(points, "2026-11-01", "last")).toEqual([
			{ x: 0, y: 10 },
			{ x: 2, y: 20 },
		]);
	});
	it("places both lines and the target inside the box", () => {
		const g = chartGeometry(
			[
				{ x: 0, y: 10 },
				{ x: 29, y: 85 },
			],
			[{ x: 0, y: 5 }],
			30,
			100,
			{ width: 600, height: 200, left: 44, bottom: 22 },
		);
		expect(g.current.split(" ")).toHaveLength(2);
		expect(g.target).not.toBeNull();
		for (const t of g.ticks) {
			expect(t.y).toBeGreaterThanOrEqual(0);
			expect(t.y).toBeLessThanOrEqual(200);
		}
		expect(g.last?.x).toBeCloseTo(592, 0);
		expect(g.currentPoints.map((p) => [p.day, p.value])).toEqual([
			[0, 10],
			[29, 85],
		]);
		expect(g.currentPoints[1]?.cx).toBeCloseTo(592, 0);
		expect(nearestPoint(g.currentPoints, 500)?.day).toBe(29);
		expect(nearestPoint(g.currentPoints, 60)?.day).toBe(0);
		expect(nearestPoint([], 60)).toBeNull();
	});
	it("names the day a point stands for", () => {
		expect(dayAfter("2026-10-30", 2)).toEqual({ year: 2026, month: 11, day: 1 });
		expect(dayAfter("bad", 2)).toBeNull();
	});
});

describe("tiles and keys", () => {
	it("moves one tile and keeps the others in order", () => {
		expect(moveItem(["a", "b", "c", "d"], 3, 1)).toEqual(["a", "d", "b", "c"]);
		expect(moveItem(["a", "b"], 0, 5)).toEqual(["a", "b"]);
	});
	it("gives the next free field key", () => {
		expect(nextFieldKey(["f1", "f3"])).toBe("f2");
		expect(nextFieldKey([])).toBe("f1");
	});
});

describe("paths", () => {
	it("reads /metrics, a board and a tab", () => {
		expect(parseMetricsView([])).toEqual({ boardId: 0, tab: "overview" });
		expect(parseMetricsView(["12"])).toEqual({ boardId: 12, tab: "overview" });
		expect(parseMetricsView(["12", "points"])).toEqual({ boardId: 12, tab: "points" });
		expect(parseMetricsView(["12", "nope"])).toBeNull();
		expect(parseMetricsView(["x"])).toBeNull();
	});
});

describe("sheet cells", () => {
	it("names cells as a spreadsheet does", () => {
		expect(cellName(0, 0)).toBe("A1");
		expect(cellName(3, 9)).toBe("D10");
		expect(cellName(25, 1)).toBe("Z2");
		expect(cellName(26, 1)).toBe("AA2");
		expect(cellName(39, 199)).toBe("AN200");
	});
});

describe("millions read as billions", () => {
	it("shows 1 000 million and up in billions, only for millions", () => {
		expect(formatValue("6063", "tr", "vi")).toBe("6,06 tỷ");
		expect(formatValue("-1250", "triệu", "vi")).toBe("-1,25 tỷ");
		expect(formatValue("999.5", "tr", "vi")).toBe("999,5 tr");
		expect(formatValue("6063", "đ", "vi")).toBe("6.063 đ");
	});
	it("labels a scale reaching 1 000 million in billions", () => {
		expect(tickLabels([6000, 4000, 2000, 0], "tr", "vi")).toEqual(["6 tỷ", "4 tỷ", "2 tỷ", "0"]);
		expect(tickLabels([600, 0], "tr", "vi")).toEqual(["600", "0"]);
	});
});
