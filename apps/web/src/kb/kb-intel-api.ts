// Security news in Knowledge («Tin tình báo», ADR 0037, 0040): what the
// user's own tunelo machine kept from the Telegram groups the user turned on
// as sources. It is open whenever Knowledge is; the server decides each
// item's band, the web lists, marks read and deletes. This is the only module
// that touches the generated KbService calls of the news; the screens read
// the types below.
//
// The text of an item was written by strangers: the screens show it as plain
// text, never as a link or markup.
import { createClient, type Transport } from "@connectrpc/connect";
import { KbIntelBand, KbIntelCategory, KbIntelTrust, KbService, type KbIntelItem as WireItem } from "@achoo254/chat-proto/kb";
import { newOpId } from "./kb-api.ts";
import { kbError } from "./kb-client.ts";

export type KbIntelBandName = "hot" | "digest" | "low";
export type KbIntelCategoryName = "own" | "trend";
export type KbIntelTrustName = "unverified" | "sourced";

export interface KbIntelItem {
	readonly id: number;
	/** null: a band this build does not know (shown with the digest). */
	readonly band: KbIntelBandName | null;
	readonly category: KbIntelCategoryName | null;
	readonly trust: KbIntelTrustName | null;
	/** 0 to 100. */
	readonly score: number;
	/** Cleaned, defanged plain text; "" with unreadable. */
	readonly text: string;
	readonly unreadable: boolean;
	readonly cves: readonly string[];
	readonly entities: readonly string[];
	/** Hosts of the links in the text, never the links. */
	readonly linkHosts: readonly string[];
	/** How many groups mentioned it. */
	readonly chatCount: number;
	/** Unix seconds. */
	readonly firstSeenAt: number;
	readonly lastSeenAt: number;
	/** 0: unread. */
	readonly readAt: number;
}

export interface KbIntelFilter {
	/** null: every band. */
	readonly band: KbIntelBandName | null;
	readonly category: KbIntelCategoryName | null;
	readonly unreadOnly: boolean;
}

/** Failures are KbErrors (kb_disabled, kb_not_found…), as for the rest of Knowledge. */
export interface KbIntelApi {
	/** Hot items first, then the most recently mentioned. */
	list(filter: KbIntelFilter): Promise<readonly KbIntelItem[]>;
	markRead(id: number): Promise<void>;
	/** Every unread item, or only those of `band`; how many it marked. */
	markAllRead(band: KbIntelBandName | null): Promise<number>;
	remove(id: number): Promise<void>;
	/** How many hot items are unread (the banner). */
	unreadHot(): Promise<number>;
}

// The enums are read inside functions only, never when the module loads.
function bandOf(band: KbIntelBand): KbIntelBandName | null {
	return band === KbIntelBand.HOT ? "hot" : band === KbIntelBand.DIGEST ? "digest" : band === KbIntelBand.LOW ? "low" : null;
}

function categoryOf(category: KbIntelCategory): KbIntelCategoryName | null {
	return category === KbIntelCategory.OWN ? "own" : category === KbIntelCategory.TREND ? "trend" : null;
}

function trustOf(trust: KbIntelTrust): KbIntelTrustName | null {
	return trust === KbIntelTrust.UNVERIFIED ? "unverified" : trust === KbIntelTrust.SOURCED ? "sourced" : null;
}

function wireBand(band: KbIntelBandName | null): KbIntelBand {
	return band === "hot" ? KbIntelBand.HOT : band === "digest" ? KbIntelBand.DIGEST : band === "low" ? KbIntelBand.LOW : KbIntelBand.UNSPECIFIED;
}

function wireCategory(category: KbIntelCategoryName | null): KbIntelCategory {
	return category === "own" ? KbIntelCategory.OWN : category === "trend" ? KbIntelCategory.TREND : KbIntelCategory.UNSPECIFIED;
}

/** int64 fields below 2^53 by the API's ID convention (ADR 0001). */
function num(value: bigint): number {
	const n = Number(value);
	return Number.isSafeInteger(n) ? n : 0;
}

function toItem(w: WireItem): KbIntelItem {
	return {
		id: num(w.id),
		band: bandOf(w.band),
		category: categoryOf(w.category),
		trust: trustOf(w.trust),
		score: w.score,
		text: w.text,
		unreadable: w.unreadable,
		cves: w.cves,
		entities: w.entities,
		linkHosts: w.linkHosts,
		chatCount: w.chatCount,
		firstSeenAt: num(w.firstSeenAt),
		lastSeenAt: num(w.lastSeenAt),
		readAt: num(w.readAt),
	};
}

/** Hot items first, low ones last; within a band, the most recently mentioned first. */
export function sortIntel(items: readonly KbIntelItem[]): KbIntelItem[] {
	const rank = (item: KbIntelItem) => (item.band === "hot" ? 0 : item.band === "low" ? 2 : 1);
	return [...items].sort((a, b) => rank(a) - rank(b) || b.lastSeenAt - a.lastSeenAt || b.id - a.id);
}

async function call<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (err) {
		throw kbError(err);
	}
}

function createKbIntelClient(transport: Transport): KbIntelApi {
	const rpc = createClient(KbService, transport);
	return {
		list: (filter) =>
			call(async () => {
				const r = await rpc.listKbIntel({
					band: wireBand(filter.band),
					category: wireCategory(filter.category),
					unreadOnly: filter.unreadOnly,
				});
				return sortIntel(r.items.map(toItem));
			}),
		markRead: (id) =>
			call(async () => {
				await rpc.markKbIntelRead({ id: BigInt(id), opId: newOpId() });
			}),
		markAllRead: (band) => call(async () => (await rpc.markAllKbIntelRead({ band: wireBand(band), opId: newOpId() })).marked),
		remove: (id) =>
			call(async () => {
				await rpc.deleteKbIntel({ id: BigInt(id), opId: newOpId() });
			}),
		unreadHot: () => call(async () => (await rpc.countKbIntelHot({})).count),
	};
}

const clients = new WeakMap<Transport, KbIntelApi>();

/** The security news calls on `transport`, one client per transport. */
export function kbIntelClient(transport: Transport): KbIntelApi {
	let client = clients.get(transport);
	if (client === undefined) {
		client = createKbIntelClient(transport);
		clients.set(transport, client);
	}
	return client;
}
