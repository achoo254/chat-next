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
 */
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { cleanText, cut } from "./arch-text.ts";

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
export type FetchFailure = "bad_url" | "blocked_address" | "resolve_failed" | "too_many_redirects" | "http_status" | "not_text" | "too_large" | "timeout" | "failed";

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
	body: Buffer;
}

/** One GET of `url` through the guarded lookup; the body is read up to `maxBytes`. */
function getOnce(url: URL, lookup: LookupFunction, maxBytes: number, signal: AbortSignal): Promise<RawResponse> {
	return new Promise((resolve, reject) => {
		const lib = url.protocol === "https:" ? https : http;
		const req = lib.request(
			url,
			{
				method: "GET",
				lookup,
				signal,
				// No pooled socket: each request resolves (and is checked) again.
				agent: false,
				headers: { accept: "text/html,text/plain;q=0.9", "accept-encoding": "identity", "user-agent": "Mozilla/5.0 (compatible; article-reader)" },
			},
			(res) => {
				const status = res.statusCode ?? 0;
				const location = typeof res.headers.location === "string" ? res.headers.location : undefined;
				const contentType = String(res.headers["content-type"] ?? "").toLowerCase();
				if ((status >= 300 && status < 400) || status < 200 || status >= 300 || !/^text\/(html|plain)|^application\/xhtml\+xml/.test(contentType)) {
					res.resume();
					resolve({ status, location, contentType, body: Buffer.alloc(0) });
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
				res.on("end", () => resolve({ status, location, contentType, body: Buffer.concat(chunks) }));
				res.on("error", (err) => reject(err));
			},
		);
		req.on("error", (err) => reject(err));
		req.end();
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

/** Fetches the article at `link`; throws FetchRefused with the reason it gave none. */
export async function fetchArticle(link: string, opts: FetchOptions = {}): Promise<Article> {
	const resolve = opts.resolve ?? defaultResolve;
	const blocked = opts.blocked ?? blockedReason;
	const maxBytes = opts.maxBytes ?? FETCH_MAX_BYTES;
	const timeout = AbortSignal.timeout(opts.timeoutMs ?? FETCH_TIMEOUT_MS);
	const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
	const lookup = guardedLookup(resolve, blocked);
	let url = fetchable(link);
	if (!url) throw new FetchRefused("bad_url");
	for (let hop = 0; ; hop++) {
		// A literal address never goes through a lookup: it is checked here.
		const host = url.hostname.replace(/^\[|\]$/g, "");
		if (isIP(host) !== 0 && blocked(host) !== undefined) throw new FetchRefused("blocked_address");
		let res: RawResponse;
		try {
			res = await getOnce(url, lookup, maxBytes, signal);
		} catch (err) {
			if (err instanceof FetchRefused) throw err;
			const cause = (err as { cause?: unknown }).cause;
			if (cause instanceof FetchRefused) throw cause;
			throw new FetchRefused(timeout.aborted ? "timeout" : "failed");
		}
		if (res.status >= 300 && res.status < 400 && res.location !== undefined) {
			if (hop >= FETCH_MAX_REDIRECTS) throw new FetchRefused("too_many_redirects");
			const next = fetchable(res.location, url);
			if (!next) throw new FetchRefused("bad_url");
			url = next;
			continue;
		}
		if (res.status < 200 || res.status >= 300) throw new FetchRefused("http_status");
		if (!/^text\/(html|plain)|^application\/xhtml\+xml/.test(res.contentType)) throw new FetchRefused("not_text");
		const body = res.body.toString("utf8");
		const page = res.contentType.startsWith("text/plain") ? { title: "", text: cleanText(body) } : articleOf(body);
		return { url: url.toString(), title: page.title, text: cut(page.text, ARTICLE_TEXT_MAX) };
	}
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

/** Tags into spaces (block tags into line breaks), entities read, whitespace folded. */
function textOfHtml(html: string): string {
	const text = html
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|section|h[1-6]|li|pre|blockquote|tr|article|header|footer)>/gi, "\n")
		.replace(/<[^>]*>/g, " ");
	return cleanText(
		decodeEntities(text)
			.split("\n")
			.map((l) => l.replace(/\s+/g, " ").trim())
			.join("\n"),
	);
}

/**
 * A page's title and main text, crudely: scripts, styles, templates, SVG,
 * forms, navigation and comments out; the first <article>, else <main>, else
 * <body>, else the whole page; tags stripped. Nothing is run.
 */
export function articleOf(html: string): { title: string; text: string } {
	const stripped = html
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<(script|style|noscript|template|svg|iframe|object|form|nav|aside)\b[\s\S]*?<\/\1\s*>/gi, " ");
	const og = /<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']{1,300})["']/i.exec(stripped)?.[1] ?? /<meta[^>]+content=["']([^"']{1,300})["'][^>]*property=["']og:title["']/i.exec(stripped)?.[1];
	const tag = /<title[^>]*>([\s\S]{0,600}?)<\/title>/i.exec(stripped)?.[1];
	// Chat keeps titles of at most 200 characters (arch-items.ts TITLE_MAX).
	const title = cut(textOfHtml(og ?? tag ?? "").replace(/\s+/g, " "), 200);
	const part = /<article\b[\s\S]*?<\/article>/i.exec(stripped)?.[0] ?? /<main\b[\s\S]*?<\/main>/i.exec(stripped)?.[0] ?? /<body\b[\s\S]*?<\/body>/i.exec(stripped)?.[0] ?? stripped.replace(/<head\b[\s\S]*?<\/head>/i, " ");
	return { title, text: textOfHtml(part) };
}
