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

/** A link starts at its scheme, even when a word runs into it ("kube.fmhttps://…"). */
const URL_RE = /https?:\/\/[^\s<>"'`)\]]+/gi;
/** Telegram's own hosts: a link there is a repost or a channel, never the article itself. */
const TELEGRAM_HOSTS = ["t.me", "telegram.me", "telegram.org", "telegram.dog", "telesco.pe"];
/** Query parameters that only track who clicked; dropped from a canonical URL. */
const TRACKING = new Set(["fbclid", "gclid", "dclid", "msclkid", "yclid", "mc_cid", "mc_eid", "ref", "ref_src", "igshid", "si"]);
/** A Telegram username: 5 to 32 letters, digits and _, starting with a letter. */
const USERNAME = "[A-Za-z][A-Za-z0-9_]{3,30}[A-Za-z0-9]";
const MENTION_RE = new RegExp(`(?:^|[^\\w@/.])@(${USERNAME})\\b`, "g");
const TME_RE = new RegExp(`https?://(?:t\\.me|telegram\\.me)/(?:s/)?(${USERNAME})(?=[/?#\\s]|$)`, "gi");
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

/**
 * A link run into the host of the one before it ("https://kube.fmhttps://ku.bz/…": a channel's site label with
 * the episode's link right after it) up to the second scheme. A link carried in another's path or query
 * (`/url?q=https://…`, `/web/2024/https://…`) is not matched: it starts after a `/`, `?` or `#`.
 */
const GLUED_LINK = /(https?:\/\/[^\s/?#<>"'`)\]]+?)(?=https?:\/\/)/gi;

/** The text with a space between two links run into each other at the first one's host; nothing else moves. */
export function unglueLinks(text: string): string {
	return text.replace(GLUED_LINK, "$1 ");
}

/** Every link of a text in canonical form, once each, in the order written (two glued links are two). */
export function linksOf(text: string): string[] {
	const out: string[] = [];
	for (const m of unglueLinks(text).matchAll(URL_RE)) {
		const url = canonicalUrl(m[0]);
		if (url !== undefined && !out.includes(url)) out.push(url);
	}
	return out;
}

/**
 * The primary article of a message: its first link to a page (a path, not only a site) on a host other than
 * Telegram's, else its first link to such a host at all; undefined when it has none. A post that names a site
 * and then links the episode keeps the episode.
 */
export function primaryLinkOf(links: readonly string[]): string | undefined {
	const outside = links.filter((url) => !isTelegramHost(hostOf(url)));
	return outside.find((url) => pathOf(url) !== "/") ?? outside[0];
}

/** The path of a URL; "/" for a site's root, a root with only a query (`/?p=123`) included: such a link comes after one with a path. */
function pathOf(url: string): string {
	try {
		return new URL(url).pathname;
	} catch {
		return "/";
	}
}

/** Hosts that only redirect to the article: the item is keyed by where they lead (arch-fetch.ts resolveShortLink). */
const SHORT_LINK_HOSTS = new Set(["ku.bz", "bit.ly", "buff.ly", "t.co", "lnkd.in", "ow.ly", "tinyurl.com", "dlvr.it", "is.gd", "rebrand.ly", "trib.al", "shorturl.at", "cutt.ly", "tiny.cc", "s.id", "goo.gl"]);

/** The link is on a link shortener's host. */
export function isShortLink(url: string): boolean {
	return SHORT_LINK_HOSTS.has(hostOf(url));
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

/** Emoji, their joiners and variation selectors. */
const EMOJI = /\p{Extended_Pictographic}|\u{FE0F}|\u{200D}|\u{20E3}/gu;
/** A greeting or a wish that opens a line (English or Vietnamese). */
const GREETING = /^(?:good\s+(?:morning|afternoon|evening|night|day)|morning|hello|hi|hey|gm|greetings|happy\s+(?:new\s+year|lunar\s+new\s+year|holidays|holiday|weekend|friday|monday|birthday|thanksgiving|easter|halloween)|merry\s+christmas|xin\s+chào|chào(?:\s+buổi\s+(?:sáng|chiều|tối))?)(?=\s|$)/iu;
/** Whom a greeting may be addressed to, and nothing else: "Good morning people", "Chào cả nhà". */
const ADDRESSEE = /^(?:(?:my\s+)?(?:people|everyone|everybody|all|y'?all|folks|friends|guys|team|devs|engineers|fam|world)|mọi\s+người|cả\s+nhà|anh\s+em|các\s+bạn|ae)?$/iu;

/**
 * Whether a line is chatter rather than a title: no letters or digits at all (emoji, punctuation), or a greeting
 * or wish followed by at most whom it greets ("Good morning people 👋", "Happy new year 🥳"; not "Hello world in
 * Rust", not "Morning standups considered harmful").
 */
export function isChatterLine(line: string): boolean {
	const plain = withoutLinks(line)
		.replace(EMOJI, " ")
		.replace(/[^\p{L}\p{N}'\s]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!/[\p{L}\p{N}]/u.test(plain)) return true;
	// A line that is only a link's label ("More: <link>", "Read more →").
	if (!/[\p{L}\p{N}]/u.test(withoutLinkLabel(withoutLinks(line)))) return true;
	const m = GREETING.exec(plain);
	return m !== null && ADDRESSEE.test(plain.slice(m[0].length).trim());
}

/**
 * A label that only points at a link, at the end of the words before it: "More:", "Read more →", "Details",
 * "Source:", "Xem thêm", "Подробнее". Not a title; the words before it are.
 */
const LINK_LABEL =
	/(?:^|[\s.,;:!?)\]»])(?:(?:read|see|learn|find\s+out)\s+more|more(?:\s+(?:here|info|details))?|details|source|link|full\s+(?:article|post|story|text)|read(?:\s+(?:it|here))?|here|xem\s+thêm|đọc\s+thêm|chi\s+tiết|nguồn|подробнее|читать(?:\s+далее)?|ссылка|источник)[\s:.\-–—>»→|•*]*$/iu;

/** The words before a link with a trailing link label taken off ("Faster pods with X. More:" → "Faster pods with X."). */
function withoutLinkLabel(before: string): string {
	const plain = before.replace(EMOJI, " ");
	const m = LINK_LABEL.exec(plain);
	if (m === null) return before;
	// Keep the separator the label followed ("X. More:" keeps "X.").
	const lead = m[0].length - m[0].replace(/^[\s.,;:!?)\]»]/u, "").length;
	return plain.slice(0, m.index + lead);
}

/** A line as a title: links and emoji out, spaces folded, leading and trailing punctuation of a lead-in (":", "→", "-") trimmed. */
function titleLine(line: string): string {
	return withoutLinks(line)
		.replace(EMOJI, " ")
		.replace(/\s+/g, " ")
		.replace(/^[\s\-–—:>»→|•*]+|[\s\-–—:>»→|•*]+$/gu, "")
		.trim();
}

/** Words of a URL's last path segment (`/how-we-cut-latency-36adddb349cc` → "How we cut latency"); "" when it has none. */
export function slugTitle(url: string): string {
	let segment: string;
	try {
		segment = decodeURIComponent(new URL(url).pathname.split("/").filter((p) => p !== "").at(-1) ?? "");
	} catch {
		return "";
	}
	const words = segment
		.replace(/\.(html?|php|aspx?)$/i, "")
		.replace(/[-_]+[0-9a-f]{8,}$/i, "")
		.replace(/[-_+]+/g, " ")
		.trim();
	if (words.split(" ").length < 2 || !/\p{L}{2}/u.test(words)) return "";
	return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/**
 * The title of a post whose article gave none (it could not be fetched): with a primary link, the words before
 * that link on its line, else the nearest line above it that is not chatter (a greeting, emoji); else the first
 * line that is not chatter; else the words of the link's path. At most `max` characters.
 */
export function postTitleOf(text: string, primaryUrl: string | undefined, max = 200): string {
	const lines = unglueLinks(text).split("\n");
	if (primaryUrl !== undefined) {
		const at = lines.findIndex((l) => linksOf(l).includes(primaryUrl));
		if (at >= 0) {
			const line = lines[at] ?? "";
			const m = [...line.matchAll(URL_RE)].find((u) => canonicalUrl(u[0]) === primaryUrl);
			const before = withoutLinkLabel(m?.index !== undefined ? line.slice(0, m.index) : "");
			if (!isChatterLine(before) && titleLine(before) !== "") return cut(titleLine(before), max);
			for (let k = at - 1; k >= 0; k--) {
				const above = lines[k] ?? "";
				if (!isChatterLine(above)) return cut(titleLine(above), max);
			}
		}
	}
	for (const line of lines) if (!isChatterLine(line)) return cut(titleLine(line), max);
	return primaryUrl !== undefined ? cut(slugTitle(primaryUrl), max) : "";
}

/** A text with every link cut to its origin (`https://host`): paths and queries say nothing Jev needs, and a long slug or id in one reads as a random token. */
export function withLinksAsOrigins(text: string): string {
	return unglueLinks(text).replace(URL_RE, (raw) => {
		try {
			const u = new URL(raw);
			return `${u.protocol}//${u.host.toLowerCase()}`;
		} catch {
			return " ";
		}
	});
}

/**
 * A text with every link cut to what may hold a secret: its user and password, host and query, without its path
 * (a slug or an id there is no secret, but a long mixed-case one reads as a random token). For the secret check.
 */
export function withLinksForSecretCheck(text: string): string {
	return text.replace(URL_RE, (raw) => {
		try {
			const u = new URL(raw);
			const user = u.username !== "" || u.password !== "" ? `${u.username}:${u.password}@` : "";
			return `${u.protocol}//${user}${u.host}${u.search}`;
		} catch {
			return raw;
		}
	});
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
	const cleaned = unglueLinks(cleanText(raw));
	const links = linksOf(cleaned);
	return { text: cut(cleaned, ARCH_TEXT_MAX), links, primaryUrl: primaryLinkOf(links), mentions: mentionsOf(cleaned) };
}
