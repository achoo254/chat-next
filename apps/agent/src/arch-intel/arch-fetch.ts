/**
 * Fetches the primary article a stranger's message links to, on the owner's
 * machine, without letting that link reach anything but the public internet
 * (SSRF). Only http and https; every name is resolved before any connection
 * and refused when one of its addresses is private, loopback, link-local,
 * unique-local IPv6, 0.0.0.0/8, CGNAT and tailnets (100.64.0.0/10), multicast
 * or reserved. The check runs inside the connection's own lookup, so the
 * address checked is the address connected to (no second resolution a
 * rebinding name could change), and again for every redirect (at most 3).
 * Ten seconds and 2 MB at most; only HTML and plain text are read, and only
 * their words are kept: nothing of the page is ever run.
 *
 * The connectors of the open networks (connectors/) and the source scout's
 * look for a site's feed send every request through the same guard
 * (guardedRequest): API calls, feeds and sign-ins alike.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { canonicalUrl, cleanText, cut, hostOf, isTelegramHost } from "./arch-text.ts";

export const FETCH_TIMEOUT_MS = 10_000;
export const FETCH_MAX_BYTES = 2 * 1024 * 1024;
export const FETCH_MAX_REDIRECTS = 3;
/** Longest article text kept. */
export const ARTICLE_TEXT_MAX = 20_000;

/** One resolved address. */
export interface ResolvedAddress {
	address: string;
	family: 4 | 6;
}

/** Resolves a host name to every address it has. */
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

export interface FetchOptions {
	resolve?: Resolver;
	/** Why an address is refused, or undefined when it may be reached; blockedReason unless a test narrows it. */
	blocked?: (address: string) => string | undefined;
	timeoutMs?: number;
	maxBytes?: number;
	signal?: AbortSignal;
}

export interface Article {
	/** The page reached after redirects. */
	url: string;
	title: string;
	text: string;
}

/** Why a fetch gave no article: a short code, never the page's own words. */
export type FetchFailure = "bad_url" | "insecure_redirect" | "blocked_address" | "resolve_failed" | "too_many_redirects" | "http_status" | "not_text" | "too_large" | "timeout" | "failed";

export class FetchRefused extends Error {
	constructor(readonly code: FetchFailure) {
		super(`article not fetched: ${code}`);
		this.name = "FetchRefused";
	}
}

const defaultResolve: Resolver = async (hostname) => {
	const all = await dnsLookup(hostname, { all: true, verbatim: true });
	return all.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
};

/** The four bytes of an IPv4 address; undefined when it is not one. */
function v4Bytes(address: string): number[] | undefined {
	const parts = address.split(".");
	if (parts.length !== 4) return undefined;
	const bytes = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : Number.NaN));
	return bytes.every((b) => b >= 0 && b <= 255) ? bytes : undefined;
}

/** The eight 16-bit groups of an IPv6 address (an embedded IPv4 tail included); undefined when it is not one. */
function v6Groups(address: string): number[] | undefined {
	let text = address.toLowerCase().replace(/%.*$/, "");
	const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
	if (tail?.[1] !== undefined) {
		const b = v4Bytes(tail[1]);
		if (!b) return undefined;
		text = `${text.slice(0, -tail[1].length)}${((b[0] ?? 0) * 256 + (b[1] ?? 0)).toString(16)}:${((b[2] ?? 0) * 256 + (b[3] ?? 0)).toString(16)}`;
	}
	const halves = text.split("::");
	if (halves.length > 2) return undefined;
	const head = halves[0] ? halves[0].split(":") : [];
	const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	const missing = 8 - head.length - rest.length;
	if ((halves.length === 1 && missing !== 0) || missing < 0) return undefined;
	const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...rest];
	if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return undefined;
	return groups.map((g) => Number.parseInt(g, 16));
}

function v4Reason(b: readonly number[]): string | undefined {
	const [a = 0, c = 0] = b;
	if (a === 0) return "this_network";
	if (a === 10) return "private";
	if (a === 100 && c >= 64 && c <= 127) return "cgnat";
	if (a === 127) return "loopback";
	if (a === 169 && c === 254) return "link_local";
	if (a === 172 && c >= 16 && c <= 31) return "private";
	if (a === 192 && c === 168) return "private";
	if (a === 192 && c === 0 && b[2] === 0) return "reserved";
	if (a === 198 && (c === 18 || c === 19)) return "reserved";
	if (a >= 224 && a <= 239) return "multicast";
	if (a >= 240) return "reserved";
	return undefined;
}

/**
 * Why an address may not be reached from the machine, or undefined for a
 * public one. An IPv6 address carrying an IPv4 one (mapped, compatible,
 * NAT64) is judged by that IPv4 address.
 */
export function blockedReason(address: string): string | undefined {
	const v4 = v4Bytes(address);
	if (v4) return v4Reason(v4);
	const g = v6Groups(address);
	if (!g) return "not_an_address";
	const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
	const embedded = [g6 >> 8, g6 & 255, g7 >> 8, g7 & 255];
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0) {
		if (g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return g7 === 1 ? "loopback" : "unspecified";
		if (g5 === 0xffff || g5 === 0) return v4Reason(embedded);
	}
	if (g0 === 0x64 && g1 === 0xff9b) return v4Reason(embedded);
	if ((g0 & 0xfe00) === 0xfc00) return "unique_local";
	if ((g0 & 0xffc0) === 0xfe80) return "link_local";
	if ((g0 & 0xffc0) === 0xfec0) return "site_local";
	if ((g0 & 0xff00) === 0xff00) return "multicast";
	if (g0 === 0x2001 && g1 === 0x0db8) return "reserved";
	return undefined;
}

/** A connection lookup that only ever hands out addresses `blocked` lets through; any other answer fails the connection. */
export function guardedLookup(resolve: Resolver, blocked: (address: string) => string | undefined): LookupFunction {
	return (hostname, options, callback) => {
		resolve(hostname).then(
			(all) => {
				if (all.length === 0) return callback(new FetchRefused("resolve_failed"), "", 4);
				if (all.some((a) => blocked(a.address) !== undefined)) return callback(new FetchRefused("blocked_address"), "", 4);
				const wanted = options.family === 4 || options.family === 6 ? all.filter((a) => a.family === options.family) : all;
				if (wanted.length === 0) return callback(new FetchRefused("resolve_failed"), "", 4);
				if (options.all === true) return (callback as unknown as (err: null, list: ResolvedAddress[]) => void)(null, wanted);
				const first = wanted[0] as ResolvedAddress;
				callback(null, first.address, first.family);
			},
			() => callback(new FetchRefused("resolve_failed"), "", 4),
		);
	};
}

interface RawResponse {
	status: number;
	location: string | undefined;
	contentType: string;
	headers: Record<string, string>;
	body: Buffer;
}

/** One request as requestOnce sends it. */
interface RawRequest {
	method: "GET" | "POST";
	headers: Record<string, string>;
	body: string | undefined;
	/** Whether a 2xx answer of this content type is read; anything else is left unread. */
	readable: (contentType: string) => boolean;
}

/** The answer's headers, lower case, the repeated ones joined. */
function headersOf(raw: http.IncomingHttpHeaders): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [name, value] of Object.entries(raw)) {
		if (value !== undefined) out[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
	}
	return out;
}

/** One request to `url` through the guarded lookup; a readable body is read up to `maxBytes`. */
function requestOnce(url: URL, lookup: LookupFunction, req: RawRequest, maxBytes: number, signal: AbortSignal): Promise<RawResponse> {
	return new Promise((resolve, reject) => {
		const lib = url.protocol === "https:" ? https : http;
		const r = lib.request(
			url,
			{
				method: req.method,
				lookup,
				signal,
				// No pooled socket: each request resolves (and is checked) again.
				agent: false,
				headers: { "accept-encoding": "identity", ...req.headers },
			},
			(res) => {
				const status = res.statusCode ?? 0;
				const location = typeof res.headers.location === "string" ? res.headers.location : undefined;
				const contentType = String(res.headers["content-type"] ?? "").toLowerCase();
				const headers = headersOf(res.headers);
				if (status < 200 || status >= 300 || !req.readable(contentType)) {
					res.resume();
					resolve({ status, location, contentType, headers, body: Buffer.alloc(0) });
					return;
				}
				const declared = Number(res.headers["content-length"] ?? "0");
				if (declared > maxBytes) {
					res.destroy();
					reject(new FetchRefused("too_large"));
					return;
				}
				const chunks: Buffer[] = [];
				let size = 0;
				res.on("data", (chunk: Buffer) => {
					size += chunk.length;
					if (size > maxBytes) {
						res.destroy();
						reject(new FetchRefused("too_large"));
						return;
					}
					chunks.push(chunk);
				});
				res.on("end", () => resolve({ status, location, contentType, headers, body: Buffer.concat(chunks) }));
				res.on("error", (err) => reject(err));
			},
		);
		r.on("error", (err) => reject(err));
		r.end(req.body);
	});
}

/** The URL a link may be fetched from: http(s) on the default or a usual port, no user or password; undefined otherwise. */
function fetchable(raw: string, base?: URL): URL | undefined {
	let url: URL;
	try {
		url = base ? new URL(raw, base) : new URL(raw);
	} catch {
		return undefined;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
	if (url.username !== "" || url.password !== "") return undefined;
	url.hash = "";
	return url;
}

/** Headers that belong to one site: dropped when a redirect leads to another. */
const SITE_HEADERS = /^(authorization|proxy-authorization|cookie|if-.*)$/i;

/**
 * The headers a redirect from `from` to `to` is followed with: another site never gets this one's credentials,
 * cookies or validators, and a request carrying a credential never goes on in clear (FetchRefused insecure_redirect).
 */
export function redirectHeaders(from: URL, to: URL, headers: Record<string, string>): Record<string, string> {
	const credentialed = Object.keys(headers).some((h) => /^(authorization|proxy-authorization|cookie)$/i.test(h));
	if (credentialed && from.protocol === "https:" && to.protocol !== "https:") throw new FetchRefused("insecure_redirect");
	if (to.origin === from.origin) return headers;
	return Object.fromEntries(Object.entries(headers).filter(([name]) => !SITE_HEADERS.test(name)));
}

/** The encoding a body declares: the Content-Type's charset, else an XML declaration's encoding; utf-8 otherwise. */
export function charsetOf(contentType: string, body: Buffer): string {
	const fromType = /;\s*charset\s*=\s*"?([\w.:-]{1,40})"?/i.exec(contentType)?.[1];
	if (fromType !== undefined) return fromType.toLowerCase();
	const start = body.subarray(0, 200).toString("latin1");
	const fromXml = /^(?:\u00EF\u00BB\u00BF)?<\?xml[^<>?]{0,150}?encoding\s*=\s*["']([\w.:-]{1,40})["']/i.exec(start)?.[1];
	return (fromXml ?? "utf-8").toLowerCase();
}

/** A body as text in the encoding it declares (one TextDecoder knows), else as UTF-8. */
export function decodeBody(body: Buffer, contentType: string): string {
	let decoder: TextDecoder;
	try {
		decoder = new TextDecoder(charsetOf(contentType, body));
	} catch {
		decoder = new TextDecoder("utf-8");
	}
	return decoder.decode(body);
}

/** One HTTP request of the Architecture code: an API call, a feed, a page. */
export interface GuardedRequest {
	url: string;
	/** GET when unset; a POST never follows a redirect. */
	method?: "GET" | "POST";
	headers?: Record<string, string>;
	body?: string;
	/** Whether a 2xx answer of this content type is read; every one when unset. */
	readable?: (contentType: string) => boolean;
}

/** What came back: the status, the headers (lower case) and the body as text (empty when not read). */
export interface GuardedResponse {
	/** The URL answered, after redirects. */
	url: string;
	status: number;
	contentType: string;
	headers: Record<string, string>;
	body: string;
}

/** Sends one request of the Architecture code; the connectors take it as their HTTP (tests pass their own). */
export type ArchHttp = (req: GuardedRequest, opts?: FetchOptions) => Promise<GuardedResponse>;

/**
 * Sends `req` to the public internet only, with the same guard as an article: every name resolved and checked
 * inside the connection's own lookup, literal addresses checked, every redirect (GET only, at most
 * FETCH_MAX_REDIRECTS) checked again, ten seconds and 2 MB at most. A redirect's answer, a 3xx after the cap
 * aside, and any status are returned as they are; throws FetchRefused when nothing came back.
 */
export const guardedRequest: ArchHttp = async (req, opts = {}) => {
	const resolve = opts.resolve ?? defaultResolve;
	const blocked = opts.blocked ?? blockedReason;
	const maxBytes = opts.maxBytes ?? FETCH_MAX_BYTES;
	const timeout = AbortSignal.timeout(opts.timeoutMs ?? FETCH_TIMEOUT_MS);
	const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
	const lookup = guardedLookup(resolve, blocked);
	const method = req.method ?? "GET";
	const raw: RawRequest = { method, headers: req.headers ?? {}, body: req.body, readable: req.readable ?? (() => true) };
	let url = fetchable(req.url);
	if (!url) throw new FetchRefused("bad_url");
	for (let hop = 0; ; hop++) {
		// A literal address never goes through a lookup: it is checked here.
		const host = url.hostname.replace(/^\[|\]$/g, "");
		if (isIP(host) !== 0 && blocked(host) !== undefined) throw new FetchRefused("blocked_address");
		let res: RawResponse;
		try {
			res = await requestOnce(url, lookup, raw, maxBytes, signal);
		} catch (err) {
			if (err instanceof FetchRefused) throw err;
			const cause = (err as { cause?: unknown }).cause;
			if (cause instanceof FetchRefused) throw cause;
			throw new FetchRefused(timeout.aborted ? "timeout" : "failed");
		}
		if (method === "GET" && res.status >= 300 && res.status < 400 && res.status !== 304 && res.location !== undefined) {
			if (hop >= FETCH_MAX_REDIRECTS) throw new FetchRefused("too_many_redirects");
			const next = fetchable(res.location, url);
			if (!next) throw new FetchRefused("bad_url");
			raw.headers = redirectHeaders(url, next, raw.headers);
			url = next;
			continue;
		}
		return { url: url.toString(), status: res.status, contentType: res.contentType, headers: res.headers, body: decodeBody(res.body, res.contentType) };
	}
};

/** Failures that may pass: the same short link is tried again later. */
const TRANSIENT_FAILURES: ReadonlySet<FetchFailure> = new Set(["timeout", "failed", "resolve_failed"]);

/**
 * Where a short link leads: the canonical URL its redirects (each checked by the guard, at most
 * FETCH_MAX_REDIRECTS) end on, without reading the page. `null` when it surely leads nowhere usable (no
 * redirect, a refused address, too many redirects, or Telegram's own page, which is never an article);
 * undefined when the request failed in a way that may pass (timeout, network), so it is worth asking again.
 * Either way the caller keeps the short link.
 */
export async function resolveShortLink(link: string, opts: FetchOptions = {}): Promise<string | null | undefined> {
	let res: GuardedResponse;
	try {
		res = await guardedRequest({ url: link, headers: { "user-agent": "Mozilla/5.0 (compatible; article-reader)" }, readable: () => false }, opts);
	} catch (err) {
		if (err instanceof FetchRefused) return TRANSIENT_FAILURES.has(err.code) ? undefined : null;
		throw err;
	}
	const end = canonicalUrl(res.url);
	if (end === undefined || end === canonicalUrl(link) || isTelegramHost(hostOf(end))) return null;
	return end;
}

const ARTICLE_TYPES = /^text\/(html|plain)|^application\/xhtml\+xml/;

/** Fetches the article at `link`; throws FetchRefused with the reason it gave none. */
export async function fetchArticle(link: string, opts: FetchOptions = {}): Promise<Article> {
	const res = await guardedRequest(
		{
			url: link,
			headers: { accept: "text/html,text/plain;q=0.9", "user-agent": "Mozilla/5.0 (compatible; article-reader)" },
			readable: (type) => ARTICLE_TYPES.test(type),
		},
		opts,
	);
	if (res.status < 200 || res.status >= 300) throw new FetchRefused("http_status");
	if (!ARTICLE_TYPES.test(res.contentType)) throw new FetchRefused("not_text");
	const page = res.contentType.startsWith("text/plain") ? { title: "", text: cleanText(res.body) } : articleOf(res.body);
	return { url: res.url, title: page.title, text: cut(page.text, ARTICLE_TEXT_MAX) };
}

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“" };

/** The few HTML entities a text needs read back; anything else stays as written. */
export function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, name: string) => {
		if (name.startsWith("#")) {
			const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
			return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		}
		return ENTITIES[name.toLowerCase()] ?? whole;
	});
}

/** Longest HTML a feed entry or a sample passes to textOfHtml (cut before, so a hostile one costs a bounded pass). */
export const HTML_TEXT_MAX = 64 * 1024;

/**
 * Tags into spaces (block tags into line breaks), entities read, whitespace folded. A tag never spans a `<`, so
 * every pattern here stops at the next one and the pass stays linear on any input.
 */
export function textOfHtml(html: string): string {
	const text = html
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|section|h[1-6]|li|pre|blockquote|tr|article|header|footer)>/gi, "\n")
		.replace(/<[^<>]*>/g, " ");
	return cleanText(
		decodeEntities(text)
			.split("\n")
			.map((l) => l.replace(/\s+/g, " ").trim())
			.join("\n"),
	);
}

const DROPPED_BLOCKS = ["script", "style", "noscript", "template", "svg", "iframe", "object", "form", "nav", "aside"];

/** Whether `lower[at]` ends a tag name (so `<a` does not match `<abbr`). */
function nameEnds(lower: string, at: number): boolean {
	const c = lower[at];
	return c === undefined || !/[a-z0-9-]/.test(c);
}

/** The page without the blocks of `name` (`<name …>…</name>`; an unclosed one runs to the end), in one pass. */
function withoutBlocks(html: string, name: string): string {
	const lower = html.toLowerCase();
	let out = "";
	let from = 0;
	for (let at = lower.indexOf(`<${name}`); at >= 0; at = lower.indexOf(`<${name}`, at + 1)) {
		if (at < from || !nameEnds(lower, at + name.length + 1)) continue;
		out += `${html.slice(from, at)} `;
		const close = lower.indexOf(`</${name}`, at);
		if (close < 0) return out;
		const end = lower.indexOf(">", close);
		from = end < 0 ? html.length : end + 1;
	}
	return out + html.slice(from);
}

/** The page without its comments (an unclosed one runs to the end), in one pass. */
function withoutComments(html: string): string {
	let out = "";
	let from = 0;
	for (let at = html.indexOf("<!--"); at >= 0; at = html.indexOf("<!--", from)) {
		out += `${html.slice(from, at)} `;
		const end = html.indexOf("-->", at + 4);
		if (end < 0) return out;
		from = end + 3;
	}
	return out + html.slice(from);
}

/** The first `<name …>…</name>` of the page; undefined when there is none closed. */
function firstBlock(html: string, lower: string, name: string): string | undefined {
	for (let at = lower.indexOf(`<${name}`); at >= 0; at = lower.indexOf(`<${name}`, at + 1)) {
		if (!nameEnds(lower, at + name.length + 1)) continue;
		const close = lower.indexOf(`</${name}`, at);
		if (close < 0) return undefined;
		const end = lower.indexOf(">", close);
		return html.slice(at, end < 0 ? html.length : end + 1);
	}
	return undefined;
}

/**
 * A page's title and main text, crudely: scripts, styles, templates, SVG,
 * forms, navigation and comments out; the first <article>, else <main>, else
 * <body>, else the whole page; tags stripped. Nothing is run. Every pass is
 * linear (indexOf scans, patterns bounded within one tag), so a hostile page
 * costs at most a few passes over its 2 MB.
 */
export function articleOf(html: string): { title: string; text: string } {
	const stripped = DROPPED_BLOCKS.reduce(withoutBlocks, withoutComments(html));
	const lower = stripped.toLowerCase();
	const og =
		/<meta\b[^<>]{0,2000}?property=["']og:title["'][^<>]{0,2000}?content=["']([^"'<>]{1,300})["']/i.exec(stripped)?.[1] ??
		/<meta\b[^<>]{0,2000}?content=["']([^"'<>]{1,300})["'][^<>]{0,2000}?property=["']og:title["']/i.exec(stripped)?.[1];
	const tag = firstBlock(stripped, lower, "title")?.replace(/^<title\b[^<>]{0,2000}>/i, "").replace(/<\/title[^<>]{0,100}>$/i, "");
	// Chat keeps titles of at most 200 characters (arch-items.ts TITLE_MAX).
	const title = cut(textOfHtml((og ?? tag ?? "").slice(0, 2000)).replace(/\s+/g, " "), 200);
	const head = firstBlock(stripped, lower, "head");
	const part = firstBlock(stripped, lower, "article") ?? firstBlock(stripped, lower, "main") ?? firstBlock(stripped, lower, "body") ?? (head !== undefined ? stripped.replace(head, " ") : stripped);
	return { title, text: textOfHtml(part) };
}
