// The figures of «Tình báo» (ADR 0040), worked out on the client from every
// security news item Knowledge keeps (at most 500, 30 days): the counts, the
// items per day in Vietnam's time, the most mentioned CVEs, entities and link
// hosts, and the short lists of hot and latest items. Pure functions only, so
// the dashboard draws what they return and the tests read them directly.
//
// An item whose text can no longer be opened (`unreadable`) still counts
// everywhere; it is only left out of the lists that show text.
import type { KbIntelItem } from "../kb/kb-intel-api.ts";

/** Vietnam is UTC+7 all year (no daylight saving). */
const SAIGON_OFFSET_SECONDS = 7 * 3600;
const DAY_SECONDS = 86_400;

export const CHART_DAYS = 30;
export const TOP_COUNT = 10;
export const LIST_COUNT = 8;

export interface IntelKpis {
	readonly total: number;
	readonly unreadHot: number;
	readonly own: number;
	/** Items of the trend kind, and of a kind this build does not know. */
	readonly trend: number;
	readonly sourced: number;
	/** Items not yet confirmed by a source, and of a trust this build does not know. */
	readonly unverified: number;
	/** Groups mentioning an item, on average, one decimal; 0 without items. */
	readonly averageGroups: number;
	/** The most groups any one item was mentioned in; 0 without items. */
	readonly mostGroups: number;
}

export interface IntelDay {
	/** "DD/MM" in Vietnam's time. */
	readonly label: string;
	readonly own: number;
	readonly trend: number;
}

export interface IntelRank {
	readonly label: string;
	/** How many items mention it (an item counts once). */
	readonly count: number;
}

export interface IntelDashboard {
	readonly kpis: IntelKpis;
	/** CHART_DAYS days, the oldest first, ending today in Vietnam's time. */
	readonly days: readonly IntelDay[];
	readonly topCves: readonly IntelRank[];
	readonly topEntities: readonly IntelRank[];
	readonly topHosts: readonly IntelRank[];
	/** Hot items with readable text, unread first, then the most recently mentioned. */
	readonly hot: readonly KbIntelItem[];
	/** The most recently mentioned items with readable text that are not in `hot`. */
	readonly latest: readonly KbIntelItem[];
}

/** The day number (days since 1970-01-01) of Unix seconds `at` in Vietnam's time. */
export function saigonDay(at: number): number {
	return Math.floor((at + SAIGON_OFFSET_SECONDS) / DAY_SECONDS);
}

function dayLabel(day: number): string {
	const date = new Date(day * DAY_SECONDS * 1000);
	return `${String(date.getUTCDate()).padStart(2, "0")}/${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function intelKpis(items: readonly KbIntelItem[]): IntelKpis {
	let unreadHot = 0;
	let own = 0;
	let sourced = 0;
	let groups = 0;
	let mostGroups = 0;
	for (const item of items) {
		if (item.band === "hot" && item.readAt === 0) unreadHot += 1;
		if (item.category === "own") own += 1;
		if (item.trust === "sourced") sourced += 1;
		groups += item.chatCount;
		mostGroups = Math.max(mostGroups, item.chatCount);
	}
	const total = items.length;
	return {
		total,
		unreadHot,
		own,
		trend: total - own,
		sourced,
		unverified: total - sourced,
		averageGroups: total === 0 ? 0 : Math.round((groups / total) * 10) / 10,
		mostGroups,
	};
}

/** Items per day by when they were last mentioned, split by kind, over the `CHART_DAYS` days ending on the day of `now`. */
export function intelDays(items: readonly KbIntelItem[], now: number): IntelDay[] {
	const today = saigonDay(now);
	const first = today - CHART_DAYS + 1;
	const own = new Array<number>(CHART_DAYS).fill(0);
	const trend = new Array<number>(CHART_DAYS).fill(0);
	for (const item of items) {
		const index = saigonDay(item.lastSeenAt) - first;
		if (index < 0 || index >= CHART_DAYS) continue;
		const counts = item.category === "own" ? own : trend;
		counts[index] = (counts[index] ?? 0) + 1;
	}
	return own.map((n, i) => ({ label: dayLabel(first + i), own: n, trend: trend[i] ?? 0 }));
}

/**
 * The `limit` values most items mention, by `key` (values with the same key
 * are one); an item counts once per value. Ties go alphabetically. The label
 * is the spelling first met.
 */
export function topValues(lists: readonly (readonly string[])[], key: (value: string) => string, limit = TOP_COUNT): IntelRank[] {
	const counts = new Map<string, { label: string; count: number }>();
	for (const list of lists) {
		const seen = new Set<string>();
		for (const raw of list) {
			const label = raw.trim();
			const k = key(label);
			if (k === "" || seen.has(k)) continue;
			seen.add(k);
			const entry = counts.get(k);
			if (entry === undefined) counts.set(k, { label, count: 1 });
			else entry.count += 1;
		}
	}
	return [...counts.values()]
		.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
		.slice(0, limit)
		.map(({ label, count }) => ({ label, count }));
}

const caseless = (value: string) => value.toLowerCase();
const hostKey = (value: string) => value.toLowerCase().replace(/\.$/, "");

export function intelDashboard(items: readonly KbIntelItem[], now: number): IntelDashboard {
	const readable = items.filter((item) => !item.unreadable);
	const recent = (a: KbIntelItem, b: KbIntelItem) => b.lastSeenAt - a.lastSeenAt || b.id - a.id;
	const unreadFirst = (a: KbIntelItem, b: KbIntelItem) => Number(a.readAt !== 0) - Number(b.readAt !== 0);
	const hot = readable
		.filter((item) => item.band === "hot")
		.sort((a, b) => unreadFirst(a, b) || recent(a, b))
		.slice(0, LIST_COUNT);
	const shown = new Set(hot.map((item) => item.id));
	const latest = readable
		.filter((item) => !shown.has(item.id))
		.sort(recent)
		.slice(0, LIST_COUNT);
	return {
		kpis: intelKpis(items),
		days: intelDays(items, now),
		// CVE ids are shown upper case, whatever case the groups wrote them in.
		topCves: topValues(
			items.map((item) => item.cves.map((cve) => cve.toUpperCase())),
			caseless,
		),
		topEntities: topValues(
			items.map((item) => item.entities),
			caseless,
		),
		topHosts: topValues(
			items.map((item) => item.linkHosts.map(hostKey)),
			hostKey,
		),
		hot,
		latest,
	};
}
