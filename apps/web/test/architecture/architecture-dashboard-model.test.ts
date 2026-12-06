// The figures of the «Kiến trúc» dashboard: counts, the 30 days by kind in
// Vietnam's time, the most cited sites and the sources that brought the most,
// and the short lists, read straight from the pure functions.
import { describe, expect, it } from "vitest";
import { ARCH_CHART_DAYS, archDashboard, archDays, shownArchNotes } from "../../src/architecture/architecture-dashboard-model.ts";
import type { KbArchItem } from "../../src/kb/kb-arch-api.ts";
import type { KbArchSource } from "../../src/kb/kb-arch-sources-api.ts";

/** 2026-12-06 10:00 in Vietnam (03:00 UTC). */
const NOW = Date.UTC(2026, 11, 6, 3) / 1000;
const DAY = 86_400;

function item(fields: Partial<KbArchItem> & Pick<KbArchItem, "id">): KbArchItem {
	return {
		kind: "pattern",
		title: `Bài ${fields.id}`,
		summary: "",
		originalTitle: "",
		unreadable: false,
		primaryUrl: "https://blog.example/a",
		primaryHost: "blog.example",
		sourceIds: [],
		sourceCount: 1,
		socialScore: 0,
		score: 70,
		firstSeenAt: NOW - 3600,
		lastSeenAt: NOW - 3600,
		readAt: 0,
		...fields,
	};
}

function source(fields: Partial<KbArchSource> & Pick<KbArchSource, "id">): KbArchSource {
	return {
		kind: "telegram",
		ref: `chan${fields.id}`,
		title: "",
		state: "trial",
		readState: "ok",
		error: "",
		seen: 0,
		kept: 0,
		trialSince: 0,
		score: null,
		sampleReason: "",
		decidedBy: null,
		decisionP: null,
		decisionReason: "",
		decidedAt: 0,
		askCount: 0,
		nextAskAt: 0,
		joinRequestedAt: 0,
		hiddenFromAi: false,
		readAt: 0,
		createdAt: 0,
		addedByOwner: false,
		...fields,
	};
}

describe("the «Kiến trúc» dashboard figures", () => {
	it("counts the items per day of Vietnam by kind, an unknown kind with discussion", () => {
		const days = archDays([item({ id: 1 }), item({ id: 2, kind: "release" }), item({ id: 3, kind: null, lastSeenAt: NOW - DAY })], NOW);
		expect(days).toHaveLength(ARCH_CHART_DAYS);
		expect(days.at(-1)).toEqual({ label: "06/12", kinds: [1, 1, 0, 0] });
		expect(days.at(-2)).toEqual({ label: "05/12", kinds: [0, 0, 0, 1] });
	});

	it("sums the figures, ranks sites and sources, and lists the items several sources posted apart from the latest", () => {
		const sources = [source({ id: 1, title: "Arch channel" }), source({ id: 2, kind: "redditSub", ref: "golang", state: "active" }), source({ id: 3, state: "candidate" })];
		const items = [
			item({ id: 5, sourceIds: [1, 2], sourceCount: 2, primaryHost: "Blog.Example." }),
			item({ id: 4, sourceIds: [1], readAt: NOW, primaryUrl: "", primaryHost: "" }),
			item({ id: 3, sourceIds: [9], unreadable: true, title: "", sourceCount: 3 }),
		];
		const d = archDashboard(items, sources, NOW);
		expect(d.kpis).toEqual({ total: 3, unread: 2, multiSource: 2, withArticle: 2, following: 2, onTrial: 1, candidates: 1 });
		expect(d.topHosts).toEqual([{ label: "blog.example", count: 2 }]);
		// A source no longer in the list is left out.
		expect(d.topSources).toEqual([
			{ label: "Arch channel", count: 2 },
			{ label: "r/golang", count: 1 },
		]);
		// The unreadable item counts but is never listed.
		expect(d.multi.map((i) => i.id)).toEqual([5]);
		expect(d.latest.map((i) => i.id)).toEqual([4]);
	});
});

describe("the pattern notes listed", () => {
	it("keeps the server's order and says how many are left out", () => {
		const notes = Array.from({ length: 10 }, (_, i) => ({ documentId: `d${i}`, title: `Mẫu ${i}`, updatedAt: NOW - i * DAY }));
		const { shown, more } = shownArchNotes(notes, 8);
		expect(shown.map((n) => n.documentId)).toEqual(["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7"]);
		expect(more).toBe(2);
		expect(shownArchNotes([], 8)).toEqual({ shown: [], more: 0 });
	});
});
