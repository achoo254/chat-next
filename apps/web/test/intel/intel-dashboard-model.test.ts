// The figures of «Tình báo»: key counts, news per day in Vietnam's time, the
// rankings (CVEs caseless, each item once) and the lists that show text.
import { describe, expect, it } from "vitest";
import type { KbIntelItem } from "../../src/kb/kb-intel-api.ts";
import { CHART_DAYS, LIST_COUNT, intelDashboard, intelDays, intelKpis, saigonDay, topValues } from "../../src/intel/intel-dashboard-model.ts";

/** 2026-12-05 12:00 in Vietnam (05:00 UTC). */
const NOW = Date.UTC(2026, 11, 5, 5, 0, 0) / 1000;

function item(fields: Partial<KbIntelItem> & Pick<KbIntelItem, "id">): KbIntelItem {
	return {
		band: "digest",
		category: "trend",
		trust: "unverified",
		score: 50,
		text: `item ${fields.id}`,
		unreadable: false,
		cves: [],
		entities: [],
		linkHosts: [],
		chatCount: 1,
		firstSeenAt: NOW - 7200,
		lastSeenAt: NOW - 3600,
		readAt: 0,
		...fields,
	};
}

describe("intelKpis", () => {
	it("counts unread hot, kinds, trust and groups", () => {
		const k = intelKpis([
			item({ id: 1, band: "hot", category: "own", trust: "sourced", chatCount: 4 }),
			item({ id: 2, band: "hot", readAt: NOW, chatCount: 1 }),
			item({ id: 3, category: null, trust: null, chatCount: 2, unreadable: true }),
		]);
		expect(k).toEqual({ total: 3, unreadHot: 1, own: 1, trend: 2, sourced: 1, unverified: 2, averageGroups: 2.3, mostGroups: 4 });
	});

	it("is all zeros without items", () => {
		expect(intelKpis([])).toEqual({ total: 0, unreadHot: 0, own: 0, trend: 0, sourced: 0, unverified: 0, averageGroups: 0, mostGroups: 0 });
	});
});

describe("intelDays", () => {
	it("puts an item on its day in Vietnam's time, not UTC's", () => {
		// 2026-12-04 18:30 UTC is already 2026-12-05 01:30 in Vietnam.
		const lateUtc = Date.UTC(2026, 11, 4, 18, 30) / 1000;
		// 2026-12-04 16:59 UTC is still 2026-12-04 23:59 in Vietnam.
		const beforeMidnight = Date.UTC(2026, 11, 4, 16, 59) / 1000;
		const days = intelDays([item({ id: 1, lastSeenAt: lateUtc, category: "own" }), item({ id: 2, lastSeenAt: beforeMidnight })], NOW);
		expect(days).toHaveLength(CHART_DAYS);
		expect(days.at(-1)).toEqual({ label: "05/12", own: 1, trend: 0 });
		expect(days.at(-2)).toEqual({ label: "04/12", own: 0, trend: 1 });
		expect(days[0]?.label).toBe("06/11");
	});

	it("leaves out items older than the window and counts unknown kinds as trends", () => {
		const days = intelDays([item({ id: 1, lastSeenAt: NOW - 40 * 86_400 }), item({ id: 2, category: null })], NOW);
		expect(days.reduce((n, d) => n + d.own + d.trend, 0)).toBe(1);
		expect(days.at(-1)?.trend).toBe(1);
	});

	it("numbers days from Vietnam's midnight", () => {
		expect(saigonDay(Date.UTC(2026, 11, 4, 17, 0) / 1000)).toBe(saigonDay(Date.UTC(2026, 11, 5, 16, 59) / 1000));
		expect(saigonDay(Date.UTC(2026, 11, 4, 16, 59) / 1000)).toBe(saigonDay(Date.UTC(2026, 11, 5, 17, 0) / 1000) - 2);
	});
});

describe("rankings", () => {
	it("ranks CVEs caseless, an item counting once, upper case shown", () => {
		const d = intelDashboard(
			[
				item({ id: 1, cves: ["cve-2026-1111", "CVE-2026-1111", "CVE-2026-2222"] }),
				item({ id: 2, cves: ["CVE-2026-1111"] }),
				item({ id: 3, cves: ["Cve-2026-2222"], unreadable: true }),
				item({ id: 4, cves: ["CVE-2026-0001"] }),
			],
			NOW,
		);
		expect(d.topCves).toEqual([
			{ label: "CVE-2026-1111", count: 2 },
			{ label: "CVE-2026-2222", count: 2 },
			{ label: "CVE-2026-0001", count: 1 },
		]);
	});

	it("merges entities and hosts that differ in case, keeps the first spelling, and stops at the limit", () => {
		const d = intelDashboard(
			[
				item({ id: 1, entities: ["Fortinet", " LockBit "], linkHosts: ["Example.com", "x.test"] }),
				item({ id: 2, entities: ["fortinet", ""], linkHosts: ["example.com."] }),
			],
			NOW,
		);
		expect(d.topEntities).toEqual([
			{ label: "Fortinet", count: 2 },
			{ label: "LockBit", count: 1 },
		]);
		expect(d.topHosts).toEqual([
			{ label: "example.com", count: 2 },
			{ label: "x.test", count: 1 },
		]);
		const many = Array.from({ length: 15 }, (_, i) => [`e${String(i).padStart(2, "0")}`]);
		expect(topValues(many, (v) => v)).toHaveLength(10);
	});
});

describe("lists", () => {
	it("shows hot items unread first, then the latest others, never unreadable ones", () => {
		const d = intelDashboard(
			[
				item({ id: 1, band: "hot", readAt: NOW, lastSeenAt: NOW - 10 }),
				item({ id: 2, band: "hot", lastSeenAt: NOW - 500 }),
				item({ id: 3, band: "hot", unreadable: true, text: "" }),
				item({ id: 4, lastSeenAt: NOW - 20 }),
				item({ id: 5, lastSeenAt: NOW - 5, unreadable: true, text: "" }),
				item({ id: 6, lastSeenAt: NOW - 1 }),
			],
			NOW,
		);
		expect(d.hot.map((i) => i.id)).toEqual([2, 1]);
		expect(d.latest.map((i) => i.id)).toEqual([6, 4]);
		// The unreadable items still count.
		expect(d.kpis.total).toBe(6);
	});

	it("keeps each list short", () => {
		const items = Array.from({ length: 30 }, (_, i) => item({ id: i + 1, band: i % 2 === 0 ? "hot" : "digest", lastSeenAt: NOW - i }));
		const d = intelDashboard(items, NOW);
		expect(d.hot).toHaveLength(LIST_COUNT);
		expect(d.latest).toHaveLength(LIST_COUNT);
	});
});
