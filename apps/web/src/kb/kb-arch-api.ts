// The news of «Kiến trúc» in Knowledge (ADR 0042): articles about software
// architecture and solutions that the user's chosen tunelo machine kept from
// its sources, one item per original article however many sources posted it.
// This is the only module that touches the generated KbService calls of the
// news; the screen reads the types below.
//
// The title and summary were written from what strangers wrote: the screen
// shows them as plain text, never as markup. Only the original article's
// address is a link, and only when it is http or https.
import { createClient, type Transport } from "@connectrpc/connect";
import { KbArchItemKind, KbService, type GetArchNotesResponse, type KbArchItem as WireItem } from "@achoo254/chat-proto/kb";
import { newOpId } from "./kb-api.ts";
import { kbError } from "./kb-client.ts";

export type KbArchItemKindName = "pattern" | "release" | "caseStudy" | "discussion";

export const ARCH_ITEM_KINDS: readonly KbArchItemKindName[] = ["pattern", "release", "caseStudy", "discussion"];

export interface KbArchItem {
	readonly id: number;
	/** null: a kind this build does not know. */
	readonly kind: KbArchItemKindName | null;
	/** "" with unreadable. */
	readonly title: string;
	readonly summary: string;
	/** The article's own title once the reader translated the item (title and summary are then Vietnamese); "" until then. */
	readonly originalTitle: string;
	readonly unreadable: boolean;
	/** The original article, as the machine normalised it (checked again before it becomes a link). */
	readonly primaryUrl: string;
	readonly primaryHost: string;
	/** The sources that mentioned it (at most 20 kept). */
	readonly sourceIds: readonly number[];
	/** How many sources mentioned it. */
	readonly sourceCount: number;
	/** The votes, stars or likes it had where it was posted; 0 without any. */
	readonly socialScore: number;
	/** 0 to 100. */
	readonly score: number;
	/** Unix seconds. */
	readonly firstSeenAt: number;
	readonly lastSeenAt: number;
	/** 0: unread. */
	readonly readAt: number;
}

/** The latest weekly digest the reader machine's AI wrote, a Knowledge document. */
export interface KbArchDigest {
	readonly documentId: string;
	readonly title: string;
	/** The ISO week, as 2026-W49. */
	readonly week: string;
	/** Unix seconds. */
	readonly updatedAt: number;
	/** Plain text, at most 400 characters. */
	readonly excerpt: string;
}

/** A pattern note, a Knowledge document rewritten as new versions over the weeks. */
export interface KbArchNote {
	readonly documentId: string;
	readonly title: string;
	/** Unix seconds. */
	readonly updatedAt: number;
}

export interface KbArchNotes {
	/** null before the first digest. */
	readonly digest: KbArchDigest | null;
	/** The latest changed first. */
	readonly notes: readonly KbArchNote[];
}

export interface KbArchFilter {
	/** null: every kind. */
	readonly kind: KbArchItemKindName | null;
	readonly unreadOnly: boolean;
}

/** Failures are KbErrors (kb_disabled, kb_not_found…), as for the rest of Knowledge. */
export interface KbArchApi {
	/** The newest first; `beforeId` 0 from the newest, else the items older than that id. */
	list(filter: KbArchFilter, beforeId: number): Promise<readonly KbArchItem[]>;
	/** Marks the items named read; how many it marked. */
	markRead(ids: readonly number[]): Promise<number>;
	/** Marks every unread item read; how many it marked. */
	markAllRead(): Promise<number>;
	/** How many items are unread (the menu's badge). */
	unread(): Promise<number>;
	/** The latest weekly digest and the pattern notes. */
	notes(): Promise<KbArchNotes>;
}

/** How many items one page asks for (the server's default). */
export const ARCH_PAGE_SIZE = 50;

// The enums are read inside functions only, never when the module loads.
function kindOf(kind: KbArchItemKind): KbArchItemKindName | null {
	switch (kind) {
		case KbArchItemKind.PATTERN:
			return "pattern";
		case KbArchItemKind.RELEASE:
			return "release";
		case KbArchItemKind.CASE_STUDY:
			return "caseStudy";
		case KbArchItemKind.DISCUSSION:
			return "discussion";
		default:
			return null;
	}
}

function wireKind(kind: KbArchItemKindName | null): KbArchItemKind {
	switch (kind) {
		case "pattern":
			return KbArchItemKind.PATTERN;
		case "release":
			return KbArchItemKind.RELEASE;
		case "caseStudy":
			return KbArchItemKind.CASE_STUDY;
		case "discussion":
			return KbArchItemKind.DISCUSSION;
		default:
			return KbArchItemKind.UNSPECIFIED;
	}
}

/** int64 fields below 2^53 by the API's ID convention (ADR 0001). */
function num(value: bigint): number {
	const n = Number(value);
	return Number.isSafeInteger(n) ? n : 0;
}

export function toArchItem(w: WireItem): KbArchItem {
	return {
		id: num(w.id),
		kind: kindOf(w.kind),
		title: w.title,
		summary: w.summary,
		originalTitle: w.originalTitle,
		unreadable: w.unreadable,
		primaryUrl: w.primaryUrl,
		primaryHost: w.primaryHost,
		sourceIds: w.sourceIds.map(num),
		sourceCount: w.sourceCount,
		socialScore: w.socialScore,
		score: w.score,
		firstSeenAt: num(w.firstSeenAt),
		lastSeenAt: num(w.lastSeenAt),
		readAt: num(w.readAt),
	};
}

export function toArchNotes(w: GetArchNotesResponse): KbArchNotes {
	const d = w.digest;
	return {
		digest: d === undefined ? null : { documentId: d.documentId, title: d.title, week: d.week, updatedAt: num(d.updatedAt), excerpt: d.excerpt },
		notes: w.notes.map((n) => ({ documentId: n.documentId, title: n.title, updatedAt: num(n.updatedAt) })),
	};
}

async function call<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (err) {
		throw kbError(err);
	}
}

function createKbArchClient(transport: Transport): KbArchApi {
	const rpc = createClient(KbService, transport);
	return {
		list: (filter, beforeId) =>
			call(async () => {
				const r = await rpc.listArchItems({ kind: wireKind(filter.kind), unreadOnly: filter.unreadOnly, beforeId: BigInt(beforeId), limit: ARCH_PAGE_SIZE });
				return r.items.map(toArchItem);
			}),
		markRead: (ids) => call(async () => (await rpc.markArchItemsRead({ ids: ids.map((id) => BigInt(id)), all: false, opId: newOpId() })).marked),
		markAllRead: () => call(async () => (await rpc.markArchItemsRead({ ids: [], all: true, opId: newOpId() })).marked),
		unread: () => call(async () => (await rpc.countArchUnread({})).count),
		notes: () => call(async () => toArchNotes(await rpc.getArchNotes({}))),
	};
}

const clients = new WeakMap<Transport, KbArchApi>();

/** The architecture news calls on `transport`, one client per transport. */
export function kbArchClient(transport: Transport): KbArchApi {
	let client = clients.get(transport);
	if (client === undefined) {
		client = createKbArchClient(transport);
		clients.set(transport, client);
	}
	return client;
}
