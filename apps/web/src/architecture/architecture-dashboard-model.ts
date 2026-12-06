// The figures of the «Kiến trúc» dashboard (ADR 0042), worked out on the
// client from every architecture news item Knowledge keeps and the source
// list (an architecture article stays worth reading for months, and an item's
// dates are those of its post, so a channel's older posts read today count
// too; only the chart is limited to the last 30 days):
// the counts, the items per day by kind in Vietnam's time, the most cited
// article sites and the sources that brought the most items, and the short
// lists of items several sources posted and of the latest ones, and which
// pattern notes are listed. Pure
// functions only, so the dashboard draws what they return and the tests read
// them directly.
//
// An item whose title can no longer be opened (`unreadable`) still counts
// everywhere; it is only left out of the lists that show text.
import type { KbArchItem, KbArchItemKindName, KbArchNote } from "../kb/kb-arch-api.ts";
import { ARCH_ITEM_KINDS } from "../kb/kb-arch-api.ts";
import type { KbArchSource } from "../kb/kb-arch-sources-api.ts";
import { saigonDay, topValues, type IntelRank } from "../intel/intel-dashboard-model.ts";
import { sourceName } from "./architecture-model.ts";

const DAY_SECONDS = 86_400;

export const ARCH_CHART_DAYS = 30;
export const ARCH_TOP_COUNT = 10;
export const ARCH_LIST_COUNT = 8;

export type ArchRank = IntelRank;

export interface ArchKpis {
	readonly total: number;
	readonly unread: number;
	/** Items that two or more sources posted. */
	readonly multiSource: number;
	/** Items with the address of an original article. */
	readonly withArticle: number;
	/** Sources being read: on trial or kept. */
	readonly following: number;
	readonly onTrial: number;
	/** Candidates the scout found that wait for the Advisor. */
	readonly candidates: number;
}

export interface ArchDay {
	/** "DD/MM" in Vietnam's time. */
	readonly label: string;
	/** One count per kind, in the order of ARCH_ITEM_KINDS. */
	readonly kinds: readonly number[];
}

export interface ArchDashboard {
	readonly kpis: ArchKpis;
	/** ARCH_CHART_DAYS days, the oldest first, ending today in Vietnam's time. */
	readonly days: readonly ArchDay[];
	readonly topHosts: readonly ArchRank[];
	readonly topSources: readonly ArchRank[];
	/** Readable items several sources posted, the most sources first, then the most recently mentioned. */
	readonly multi: readonly KbArchItem[];
	/** The most recently mentioned readable items that are not in `multi`. */
	readonly latest: readonly KbArchItem[];
}

export function archKpis(items: readonly KbArchItem[], sources: readonly KbArchSource[]): ArchKpis {
	return {
		total: items.length,
		unread: items.filter((item) => item.readAt === 0).length,
		multiSource: items.filter((item) => item.sourceCount >= 2).length,
		withArticle: items.filter((item) => item.primaryUrl !== "").length,
		following: sources.filter((s) => s.state === "trial" || s.state === "active").length,
		onTrial: sources.filter((s) => s.state === "trial").length,
		candidates: sources.filter((s) => s.state === "candidate").length,
	};
}

function dayLabel(day: number): string {
	const date = new Date(day * DAY_SECONDS * 1000);
	return `${String(date.getUTCDate()).padStart(2, "0")}/${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** The chart's row of a kind; a kind this build does not know counts with discussion. */
function kindIndex(kind: KbArchItemKindName | null): number {
	return ARCH_ITEM_KINDS.indexOf(kind ?? "discussion");
}

/** Items per day by when they were last mentioned, split by kind, over the ARCH_CHART_DAYS days ending on the day of `now`. */
export function archDays(items: readonly KbArchItem[], now: number): ArchDay[] {
	const today = saigonDay(now);
	const first = today - ARCH_CHART_DAYS + 1;
	const counts = Array.from({ length: ARCH_CHART_DAYS }, () => new Array<number>(ARCH_ITEM_KINDS.length).fill(0));
	for (const item of items) {
		const row = counts[saigonDay(item.lastSeenAt) - first];
		if (row === undefined) continue;
		const k = kindIndex(item.kind);
		row[k] = (row[k] ?? 0) + 1;
	}
	return counts.map((kinds, i) => ({ label: dayLabel(first + i), kinds }));
}

const hostKey = (value: string) => value.toLowerCase().replace(/\.$/, "");

export function archDashboard(items: readonly KbArchItem[], sources: readonly KbArchSource[], now: number): ArchDashboard {
	const names = new Map(sources.map((s) => [s.id, sourceName(s)]));
	const readable = items.filter((item) => !item.unreadable);
	const recent = (a: KbArchItem, b: KbArchItem) => b.lastSeenAt - a.lastSeenAt || b.id - a.id;
	const multi = readable
		.filter((item) => item.sourceCount >= 2)
		.sort((a, b) => b.sourceCount - a.sourceCount || recent(a, b))
		.slice(0, ARCH_LIST_COUNT);
	const shown = new Set(multi.map((item) => item.id));
	return {
		kpis: archKpis(items, sources),
		days: archDays(items, now),
		topHosts: topValues(
			items.map((item) => (item.primaryHost === "" ? [] : [hostKey(item.primaryHost)])),
			hostKey,
			ARCH_TOP_COUNT,
		),
		// A source no longer in the list (removed since) is left out rather than named by its number.
		topSources: topValues(
			items.map((item) => item.sourceIds.flatMap((id) => names.get(id) ?? [])),
			(name) => name,
			ARCH_TOP_COUNT,
		),
		multi,
		latest: readable
			.filter((item) => !shown.has(item.id))
			.sort(recent)
			.slice(0, ARCH_LIST_COUNT),
	};
}

/** Pattern notes the dashboard lists; the rest are in Knowledge › Kiến trúc. */
export const ARCH_NOTES_SHOWN = 8;

/** The pattern notes listed on the dashboard (the latest changed first, as the server gives them) and how many are left out. */
export function shownArchNotes(notes: readonly KbArchNote[], max: number = ARCH_NOTES_SHOWN): { readonly shown: readonly KbArchNote[]; readonly more: number } {
	return { shown: notes.slice(0, max), more: Math.max(0, notes.length - max) };
}
