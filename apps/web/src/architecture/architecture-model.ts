// «Kiến trúc» as data (ADR 0042): which address of a piece of news may be a
// link, the list after items were read, and for the sources in Knowledge ›
// Nguồn dữ liệu what each one says of itself, the latest decision on it and
// who made it, the kept-to-seen ratio of its trial, which decisions the user
// may still make, the Telegram channel name typed by hand and the seed
// keywords. Pure functions only, so the screens draw what they return and the
// tests read them directly.
import type { KbArchItem } from "../kb/kb-arch-api.ts";
import type { KbArchDecisionName, KbArchReader, KbArchSource, KbArchSourceKindName, KbArchSourceList } from "../kb/kb-arch-sources-api.ts";
import type { ArchitectureCopy } from "./copy-vi.ts";

/**
 * The original article's address when it may be a link: http or https with a host and no user name in it; null
 * otherwise (the item then shows its host as plain text only).
 */
export function articleUrl(item: Pick<KbArchItem, "primaryUrl">): string | null {
	let url: URL;
	try {
		url = new URL(item.primaryUrl);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return null;
	if (url.hostname === "" || url.username !== "" || url.password !== "") return null;
	return url.href;
}

/** The list once `ids` were read at `at`: they leave a list of unread items only, else they show as read. */
export function itemsAfterRead(items: readonly KbArchItem[], ids: readonly number[], at: number, unreadOnly: boolean): KbArchItem[] {
	const read = new Set(ids);
	return items.flatMap((item) => {
		if (!read.has(item.id) || item.readAt !== 0) return [item];
		return unreadOnly ? [] : [{ ...item, readAt: at }];
	});
}

/** The items once every one was read. */
export function itemsAllRead(items: readonly KbArchItem[], at: number, unreadOnly: boolean): KbArchItem[] {
	return unreadOnly ? [] : items.map((item) => (item.readAt === 0 ? { ...item, readAt: at } : item));
}

/**
 * The latest decision on a source, from its state: the scout's candidate waits for the Advisor ("pending") or was put
 * off ("later"); a source on trial was approved, an active one kept. null for a state this build does not know.
 */
export type ArchDecisionShown = "pending" | "later" | "approve" | "keep" | "reject" | "drop";

export function decisionOf(source: KbArchSource): ArchDecisionShown | null {
	switch (source.state) {
		case "candidate":
			return source.askCount > 0 ? "later" : "pending";
		case "trial":
			return "approve";
		case "active":
			return "keep";
		case "rejected":
			return "reject";
		case "dropped":
			return "drop";
		default:
			return null;
	}
}

/** The Advisor's confidence as a whole percent ("82 %" is the copy's business); null without one or for the user's decision. */
export function confidenceOf(source: KbArchSource): number | null {
	if (source.decidedBy !== "advisor" || source.decisionP === null) return null;
	return Math.min(100, Math.max(0, Math.round(source.decisionP)));
}

/** The decisions the user may still make: approve one not read, reject a candidate, drop one read. */
export function overrideChoices(source: KbArchSource): KbArchDecisionName[] {
	switch (source.state) {
		case "candidate":
			return ["approve", "reject"];
		case "trial":
		case "active":
			return ["drop"];
		case "rejected":
		case "dropped":
			return ["approve"];
		default:
			return [];
	}
}

/** What a source read by the machine says of itself; only for a source on trial or kept. */
export type ArchReadShown = "noReader" | "hidden" | "waitingJoin" | "heldJoin" | "noAi" | "error" | "waiting" | "ok";

export function readShown(source: KbArchSource, hasReader: boolean): ArchReadShown | null {
	if (source.state !== "trial" && source.state !== "active") return null;
	if (source.hiddenFromAi || source.readState === "hidden") return "hidden";
	if (source.readState === "waitingJoin") return source.joinRequestedAt === 0 ? "heldJoin" : "waitingJoin";
	if (!hasReader) return "noReader";
	if (source.readState === "noAi") return "noAi";
	if (source.readState === "error") return "error";
	if (source.readAt === 0) return "waiting";
	return "ok";
}

/** Kept of seen during the trial, as a whole percent; null before anything was seen. */
export function keptPercent(source: Pick<KbArchSource, "kept" | "seen">): number | null {
	if (source.seen <= 0) return null;
	return Math.round((Math.min(source.kept, source.seen) / source.seen) * 100);
}

const GROUP_RANK: Readonly<Record<string, number>> = { trial: 0, active: 0, candidate: 1, rejected: 2, dropped: 2 };

/** The sources read first, then the candidates, then those rejected or dropped; the server's order within each. */
export function sortSources(sources: readonly KbArchSource[]): KbArchSource[] {
	const rank = (s: KbArchSource) => GROUP_RANK[s.state ?? ""] ?? 3;
	return sources.map((s, i) => ({ s, i })).sort((a, b) => rank(a.s) - rank(b.s) || a.i - b.i).map(({ s }) => s);
}

/** The machine the picker shows: the chosen one, else the one reading the intelligence sources as a suggestion (not saved). */
export function suggestedReader(list: Pick<KbArchSourceList, "reader" | "intelReader">): { readonly reader: KbArchReader | null; readonly suggested: boolean } {
	if (list.reader !== null) return { reader: list.reader, suggested: false };
	if (list.intelReader !== null && !list.intelReader.gone) return { reader: list.intelReader, suggested: true };
	return { reader: null, suggested: false };
}

/** Telegram's public names, as the server checks them: a letter, then 4 to 32 letters, digits or underscores. */
const TELEGRAM_NAME = /^[a-z][a-z0-9_]{3,31}$/;
const TELEGRAM_HOSTS = new Set(["t.me", "telegram.me", "www.t.me", "www.telegram.me"]);

/**
 * The channel name of what the user typed: "@name", "name", "t.me/name" or "https://t.me/name" (a "/s/" preview
 * link too), in lower case; null for anything else, invite links included (a private channel cannot be a source).
 */
export function telegramRef(raw: string): string | null {
	let text = raw.trim();
	if (text === "") return null;
	if (/^(https?:\/\/)?(www\.)?(t|telegram)\.me\//i.test(text)) {
		let url: URL;
		try {
			url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
		} catch {
			return null;
		}
		if (!TELEGRAM_HOSTS.has(url.hostname.toLowerCase())) return null;
		const parts = url.pathname.split("/").filter((p) => p !== "");
		if (parts[0] === "s") parts.shift();
		if (parts.length !== 1) return null;
		text = parts[0] ?? "";
	}
	const name = text.replace(/^@/, "").toLowerCase();
	return TELEGRAM_NAME.test(name) ? name : null;
}

/** The most characters of a keyword (the server's limit). */
export const KEYWORD_MAX_LENGTH = 60;

export type KeywordRefusal = "empty" | "tooLong" | "duplicate" | "full";

/** The keywords with `raw` added at the end, or why it cannot be. */
export function addKeyword(keywords: readonly string[], raw: string, max: number): { readonly keywords: readonly string[] } | { readonly refused: KeywordRefusal } {
	const word = raw.replace(/\s+/g, " ").trim();
	if (word === "") return { refused: "empty" };
	if ([...word].length > KEYWORD_MAX_LENGTH) return { refused: "tooLong" };
	const low = word.toLowerCase();
	if (keywords.some((k) => k.toLowerCase() === low)) return { refused: "duplicate" };
	if (keywords.length >= max) return { refused: "full" };
	return { keywords: [...keywords, word] };
}

/** The keywords without the one at `index`. */
export function removeKeyword(keywords: readonly string[], index: number): string[] {
	return keywords.filter((_, i) => i !== index);
}

/** A source's name: its title, else its reference as people write it (@channel, @handle, r/subreddit). */
export function sourceName(source: Pick<KbArchSource, "title" | "ref" | "kind">): string {
	if (source.title !== "") return source.title;
	switch (source.kind) {
		case "telegram":
		case "blueskyActor":
			return `@${source.ref}`;
		case "redditSub":
			return `r/${source.ref}`;
		default:
			return source.ref;
	}
}

/** The kinds of the sources an item came from, each once, in the order of its sources; unknown sources are skipped. */
export function itemSourceKinds(item: Pick<KbArchItem, "sourceIds">, kinds: ReadonlyMap<number, KbArchSourceKindName>): KbArchSourceKindName[] {
	const out: KbArchSourceKindName[] = [];
	for (const id of item.sourceIds) {
		const kind = kinds.get(id);
		if (kind !== undefined && !out.includes(kind)) out.push(kind);
	}
	return out;
}

/**
 * The server's own words after its code word ("kb_invalid: kb: invalid: ref is not a valid rss reference" gives "ref
 * is not a valid rss reference"); "" when it said nothing more.
 */
export function serverDetail(message: string): string {
	const rest = message.trim().replace(/^kb_[a-z_]+:\s*/, "");
	if (rest === message.trim()) return "";
	return rest.replace(/^kb:\s*[a-z ]+:\s*/, "").trim();
}

/**
 * A read or join error code in plain words. The Bluesky key instructions of no_credentials only go with a Bluesky
 * source (Reddit reads its public feed without keys), so any other source shows the bare code.
 */
export function readErrorText(code: string, copy: ArchitectureCopy, kind: KbArchSourceKindName | null = null): string {
	if (code === "no_credentials" && kind !== "blueskyActor") return copy.panel.errorOther(code);
	return copy.panel.errors[code] ?? copy.panel.errorOther(code);
}
