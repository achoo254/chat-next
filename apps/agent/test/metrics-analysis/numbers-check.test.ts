// No invented numbers: what the analysis writes must be a number the tools
// returned, or a difference or percentage of two values of one series.
import { describe, expect, test } from "vitest";
import { unknownNumbers, writtenNumbers } from "../../src/metrics-analysis/numbers-check.ts";

// Every number below is made up.
const SERIES = JSON.stringify({
	board: "Bảng thử",
	series: [
		{ id: 3, name: "Doanh thu", unit: "tr", period: "day", target: "1500", points: [
			{ period_start: "2026-11-23", value: "1204.5", sources: [{ source_id: 9, value: "1204.5" }] },
			{ period_start: "2026-11-30", value: "1317.25", sources: [{ source_id: 9, value: "1317.25" }, { source_id: 11, value: "1320" }] },
		] },
		{ id: 4, name: "Đơn", unit: "", period: "day", points: [{ period_start: "2026-11-30", value: "86" }] },
	],
});

describe("the numbers check", () => {
	test("reads numbers written either way, not dates, years, list markers or codes", () => {
		const raw = writtenNumbers("1. Tuần 23/11–29/11/2026, tháng 11/2026, ngày 2026-11-30, quý Q4: 1.317,25 tr và 1,204.5 tr, giảm -3%").map((w) => w.raw);
		expect(raw).toEqual(["1.317,25", "1,204.5", "-3"]);
	});

	test("takes numbers the tools returned, and differences and percentages within one series", () => {
		const text = [
			"Doanh thu tuần này 1.317,25 tr, tuần trước 1.204,5 tr: tăng 112,75 tr (+9,4%).",
			"Đạt 87,8% mục tiêu 1.500 tr. Nguồn thứ hai báo 1.320 tr, lệch 2,75 tr.",
			"Đơn: 86. Có 2 nguồn.",
		].join("\n");
		expect(unknownNumbers(text, [SERIES])).toEqual([]);
	});

	test("names a number nothing accounts for, a sum it worked out itself, a percentage across two metrics", () => {
		expect(unknownNumbers("Doanh thu 1.400 tr.", [SERIES])).toEqual(["1.400"]);
		expect(unknownNumbers("Cộng hai tuần 2.521,75 tr.", [SERIES])).toEqual(["2.521,75"]);
		expect(unknownNumbers("Đơn bằng 6,5% doanh thu.", [SERIES])).toEqual(["6,5"]);
		expect(unknownNumbers("Tăng 9,4%.", [])).toEqual(["9,4"]);
	});
});
