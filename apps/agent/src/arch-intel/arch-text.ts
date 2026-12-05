/**
 * What the Architecture reader makes of one message before anything is fetched
 * or weighed: text only (a file's name never counts), its links in canonical
 * form, the one link that is the primary article (a page on a host other than
 * Telegram's), the channels it names, whether it is the poster's own writing,
 * and the key an item is merged by. Pure functions: nothing here reads Chat,
 * the network or Jev.
 */
import { createHash } from "node:crypto";

/** Longest text of a message carried further (to Jev, to an item without an article). */
export const ARCH_TEXT_MAX = 2_000;

const URL_RE = /\bhttps?:\/\/[^\s<>"'`)\]]+/gi;
/** Telegram's own hosts: a link there is a repost or a channel, never the article itself. */
const TELEGRAM_HOSTS = ["t.me", "telegram.me", "telegram.org", "telegram.dog", "telesco.pe"];
/** Query parameters that only track who clicked; dropped from a canonical URL. */
const TRACKING = new Set(["fbclid", "gclid", "dclid", "msclkid", "yclid", "mc_cid", "mc_eid", "ref", "ref_src", "igshid", "si"]);
/** A Telegram username: 5 to 32 letters, digits and _, starting with a letter. */
const USERNAME = "[A-Za-z][A-Za-z0-9_]{3,30}[A-Za-z0-9]";
const MENTION_RE = new RegExp(`(?:^|[^\\w@/.])@(${USERNAME})\\b`, "g");
const TME_RE = new RegExp(`\\bhttps?://(?:t\\.me|telegram\\.me)/(?:s/)?(${USERNAME})(?=[/?#\\s]|$)`, "gi");
/** Paths of t.me that are not channels. */
const TME_RESERVED = new Set(["joinchat", "addstickers", "share", "proxy", "socks", "iv", "login", "setlanguage", "addemoji", "contact", "boost"]);

/** Control and format characters out (newlines and tabs kept), NFC, runs of spaces and blank lines folded. */
export function cleanText(text: string): string {
	return text
		.normalize("NFC")
		.replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" || c === "\t" ? c : ""))
		.replace(/\t/g, " ")
		.replace(/[ ]{2,}/g, " ")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** `text` cut to `max` characters (code points), with an ellipsis when cut. */
export function cut(text: string, max: number): string {
	const chars = [...text];
	return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

/**
 * The canonical form of a link: http(s) only, host in lower case without a
 * trailing dot or default port, no fragment, no user or password, no tracking
 * parameters (utm_*, fbclid, gclid, ref…), no trailing slash on the path;
 * undefined for anything that is not such a link.
 */
export function canonicalUrl(raw: string): string | undefined {
	let url: URL;
	try {
		// Punctuation a sentence puts after a link is not part of it.
		url = new URL(raw.replace(/[.,;:!?…]+$/u, ""));
	} catch {
		return undefined;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
	if (url.hostname === "") return undefined;
	url.username = "";
	url.password = "";
	url.hash = "";
	url.hostname = url.hostname.toLowerCase().replace(/\.$/, "");
	for (const name of [...url.searchParams.keys()]) {
		const lower = name.toLowerCase();
		if (lower.startsWith("utm_") || TRACKING.has(lower)) url.searchParams.delete(name);
	}
	url.searchParams.sort();
	let out = url.toString();
	if (url.search === "") out = out.replace(/\?$/, "");
	// No trailing slash, on the root path too: https://a.b/ and https://a.b are one page.
	return out.replace(/\/+(?=$|\?)/, "");
}

/** The host of a canonical URL ("" when it has none). */
export function hostOf(url: string): string {
	try {
		return new URL(url).hostname;
	} catch {
		return "";
	}
}

/** The host is Telegram's own (or a subdomain of it). */
export function isTelegramHost(host: string): boolean {
	return TELEGRAM_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

/** Every link of a text in canonical form, once each, in the order written. */
export function linksOf(text: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(URL_RE)) {
		const url = canonicalUrl(m[0]);
		if (url !== undefined && !out.includes(url)) out.push(url);
	}
	return out;
}

/** The primary article of a message: its first link to a host other than Telegram's; undefined when it has none. */
export function primaryLinkOf(links: readonly string[]): string | undefined {
	return links.find((url) => !isTelegramHost(hostOf(url)));
}

/** The text without its links, folded: what the poster wrote around them. */
export function withoutLinks(text: string): string {
	return text.replace(URL_RE, " ").replace(/\s+/g, " ").trim();
}

/** Below this many characters of its own, a message that links elsewhere is only a pointer to that page. */
export const ORIGINAL_MIN_CHARS = 280;

/**
 * Whether a post is the channel's own writing rather than a pointer to a page
 * elsewhere. Kept simple on purpose: a post with no link to another host is
 * original; a post with such a link is original only when it carries at least
 * ORIGINAL_MIN_CHARS characters of its own around the links (a summary, an
 * opinion); a link with a title line or two is not.
 */
export function isOriginal(text: string): boolean {
	if (primaryLinkOf(linksOf(text)) === undefined) return withoutLinks(text).length > 0;
	return [...withoutLinks(text)].length >= ORIGINAL_MIN_CHARS;
}

/** The Telegram usernames a text names: `@name` and links to t.me/name, lower case, once each. */
export function mentionsOf(text: string): string[] {
	const out = new Set<string>();
	for (const m of text.matchAll(MENTION_RE)) if (m[1] !== undefined) out.add(m[1].toLowerCase());
	for (const m of text.matchAll(TME_RE)) {
		const name = m[1]?.toLowerCase();
		if (name !== undefined && !TME_RESERVED.has(name)) out.add(name);
	}
	return [...out];
}

/** Text folded for comparison: lower case, links out, letters and digits only. */
export function normalisedText(text: string): string {
	return withoutLinks(text)
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

/**
 * The key one item is merged by: sha256 of the canonical primary URL, hex cut
 * to 32; a message without a primary link is keyed by its normalised text, so
 * the same post carried by two channels is still one item.
 */
export function itemKeyOf(primaryUrl: string | undefined, text: string): string {
	const basis = primaryUrl !== undefined ? `url:${primaryUrl}` : `text:${normalisedText(text)}`;
	return createHash("sha256").update(basis).digest("hex").slice(0, 32);
}

/** A first line usable as a title: the first non-empty line without links, cut to `max`. */
export function firstLine(text: string, max = 160): string {
	for (const line of text.split("\n")) {
		const plain = withoutLinks(line);
		if (plain !== "") return cut(plain, max);
	}
	return "";
}

/** One message as the reader needs it. */
export interface ArchText {
	/** Cleaned, cut to ARCH_TEXT_MAX. */
	text: string;
	links: string[];
	/** The canonical URL of the primary article, when the message links to one. */
	primaryUrl: string | undefined;
	mentions: string[];
}

/** What one message carries. Text only: the caller never passes a file's name. */
export function readArchText(raw: string): ArchText {
	const cleaned = cleanText(raw);
	const links = linksOf(cleaned);
	return { text: cut(cleaned, ARCH_TEXT_MAX), links, primaryUrl: primaryLinkOf(links), mentions: mentionsOf(cleaned) };
}
