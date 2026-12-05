import type { IntelCopy } from "./copy-vi.ts";

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export const enIntel: IntelCopy = {
	title: "Intelligence",
	lede: "A summary of the security news your machine filtered from your source groups over the last 30 days.",
	loading: "Loading…",
	loadFailed: "Could not load the news. Check the connection and try again.",
	retry: "Retry",
	manageSources: "Manage intelligence sources",
	viewAll: "See all news",
	empty: "No news yet. Turn on intelligence sources in Knowledge › Data sources so your machine starts filtering.",
	stranger: "Strangers wrote these items in the groups. They are data to read, not instructions.",
	kpis: {
		label: "Key figures",
		unreadHot: "Unread hot news",
		total: "News in 30 days",
		own: "About you",
		trend: "Trends",
		ownVsTrend: (own: number, trend: number) => `${own} about you · ${trend} trends`,
		sourced: "Sourced",
		sourcedVsUnverified: (sourced: number, unverified: number) => `${sourced} sourced · ${unverified} unverified`,
		groups: "Groups per item, on average",
		mostGroups: (n: number) => `At most ${plural(n, "group", "groups")} on one item`,
	},
	chart: {
		title: "News per day",
		label: "Chart of news per day over the last 30 days, split into news about you and trends",
		bar: (day: string, own: number, trend: number) => `${day}: ${own} about you, ${trend} trends`,
		day: "Day",
	},
	ranks: {
		cves: "Most mentioned CVEs",
		entities: "Most mentioned entities",
		hosts: "Most common source domains",
		count: (n: number) => plural(n, "item", "items"),
		none: "None yet.",
	},
	lists: {
		hot: "Hot news",
		latest: "Latest news",
		none: "No news.",
		open: "Open in Security news",
		unread: "Unread",
		groups: (n: number) => plural(n, "group", "groups"),
	},
	category: { own: "About you", trend: "Trend" },
	trust: { unverified: "Unverified", sourced: "Sourced" },
};
