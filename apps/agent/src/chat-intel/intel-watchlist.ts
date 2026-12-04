/**
 * What touches the owner's work, kept on the machine only: `chat-intel-watchlist.json`
 * in tunelo's data folder, owner-only, written by the owner (never in a repo, never
 * sent to Chat's server). Matching happens here, before anything goes to Jev, and
 * what matches is hidden from the question (intel-text.ts), so Jev never learns it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const CHAT_INTEL_WATCHLIST_FILE = "chat-intel-watchlist.json";

/** domain and ip: infrastructure; brand and product: the organisation's names; tech: software it runs; topic: a subject of the owner's work. */
export type WatchKind = "domain" | "ip" | "brand" | "product" | "tech" | "topic";
const KINDS: readonly WatchKind[] = ["domain", "ip", "brand", "product", "tech", "topic"];

export interface WatchTerm {
	kind: WatchKind;
	/** Folded: lower case, no accents. */
	value: string;
}

export interface WatchHit {
	kind: WatchKind;
	value: string;
}

/** Lower case with no accents ("Đạt" and "dat" match). */
export function fold(text: string): string {
	return text
		.normalize("NFD")
		.replace(/[̀-ͯ]/g, "")
		.replace(/đ/gi, "d")
		.toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/;

function ipToInt(ip: string): number | undefined {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
	if (!m) return undefined;
	const parts = m.slice(1, 5).map(Number);
	if (parts.some((n) => n > 255)) return undefined;
	return ((parts[0] ?? 0) * 2 ** 24 + (parts[1] ?? 0) * 2 ** 16 + (parts[2] ?? 0) * 2 ** 8 + (parts[3] ?? 0)) >>> 0;
}

/** Whether `ip` is the address `term` names or inside the range it names (a.b.c.d or a.b.c.d/n). */
function ipMatches(term: string, ip: string): boolean {
	const m = IPV4.exec(term);
	if (!m) return false;
	const mine = ipToInt(ip);
	if (mine === undefined) return false;
	const base = ipToInt(`${m[1]}.${m[2]}.${m[3]}.${m[4]}`);
	if (base === undefined) return false;
	const bits = m[5] === undefined ? 32 : Number(m[5]);
	if (bits > 32) return false;
	const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
	return (mine & mask) === (base & mask);
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class Watchlist {
	private readonly file: string;
	private cache: { at: number; terms: WatchTerm[] } | undefined;

	constructor(
		dataDir: string,
		private readonly log: (line: string) => void = () => undefined,
	) {
		this.file = join(dataDir, CHAT_INTEL_WATCHLIST_FILE);
	}

	/** The terms now in the file (read again at most every 30 s, so an edit applies without a restart). */
	terms(now = Date.now()): WatchTerm[] {
		if (this.cache && now - this.cache.at < 30_000) return this.cache.terms;
		const terms = this.read();
		this.cache = { at: now, terms };
		return terms;
	}

	private read(): WatchTerm[] {
		let text: string;
		try {
			text = readFileSync(this.file, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.log(`chat intel: ${CHAT_INTEL_WATCHLIST_FILE} not read (${(err as Error).message})`);
			return [];
		}
		try {
			const raw = JSON.parse(text) as unknown;
			const list = isRecord(raw) && Array.isArray(raw.terms) ? raw.terms : [];
			const seen = new Set<string>();
			const out: WatchTerm[] = [];
			for (const entry of list) {
				if (!isRecord(entry) || typeof entry.value !== "string" || !KINDS.includes(entry.kind as WatchKind)) continue;
				const value = fold(entry.value.trim());
				if (value.length < 2 || seen.has(`${String(entry.kind)}:${value}`)) continue;
				seen.add(`${String(entry.kind)}:${value}`);
				out.push({ kind: entry.kind as WatchKind, value });
			}
			return out;
		} catch (err) {
			this.log(`chat intel: ${CHAT_INTEL_WATCHLIST_FILE} is not valid JSON, nothing is matched (${(err as Error).message})`);
			return [];
		}
	}
}

/** The hosts and IPv4 addresses a text names, folded; `hosts` also holds the host of every URL. */
export interface Named {
	hosts: string[];
	ips: string[];
}

/** What of `terms` the text names; each term at most once. Exported for tests. */
export function matchWatchlist(text: string, named: Named, terms: readonly WatchTerm[]): WatchHit[] {
	const folded = fold(text);
	const hits: WatchHit[] = [];
	for (const term of terms) {
		let hit: boolean;
		if (term.kind === "ip") hit = named.ips.some((ip) => ipMatches(term.value, ip));
		else if (term.kind === "domain") hit = named.hosts.some((h) => h === term.value || h.endsWith(`.${term.value}`)) || new RegExp(`(?<![\\p{L}\\p{N}-])${escapeRegExp(term.value)}(?![\\p{L}\\p{N}-])`, "u").test(folded);
		else hit = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(term.value)}(?![\\p{L}\\p{N}_])`, "u").test(folded);
		if (hit) hits.push({ kind: term.kind, value: term.value });
	}
	return hits;
}

/** The terms of kinds Jev must not learn (infrastructure and the organisation's names). */
export function hiddenTerms(terms: readonly WatchTerm[]): WatchTerm[] {
	return terms.filter((t) => t.kind === "domain" || t.kind === "ip" || t.kind === "brand" || t.kind === "product");
}

/**
 * The text with every domain, IP, brand and product term of the watchlist
 * replaced by a neutral tag (case and accents ignored), so a question to Jev
 * never carries what identifies the owner's organisation. tech and topic terms
 * stay: they are public names that Jev needs to judge a news item.
 */
export function redactWatchlist(text: string, terms: readonly WatchTerm[]): string {
	// NFC first: a precomposed letter folds to one letter, so offsets of the folded copy are the text's own.
	let out = text.normalize("NFC");
	for (const term of [...hiddenTerms(terms)].sort((a, b) => b.value.length - a.value.length)) {
		const tag = term.kind === "domain" || term.kind === "ip" ? "[hạ tầng]" : "[tổ chức]";
		if (term.kind === "ip") {
			const m = IPV4.exec(term.value);
			if (!m) continue;
			out = out.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, (ip) => (ipMatches(term.value, ip) ? tag : ip));
			continue;
		}
		// Accents are folded away character by character, so the pattern is built on the folded text and applied to the folded copy's offsets.
		const folded = fold(out);
		const re = new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegExp(term.value)}(?![\\p{L}\\p{N}_-])`, "gu");
		let rebuilt = "";
		let last = 0;
		for (const m of folded.matchAll(re)) {
			rebuilt += out.slice(last, m.index) + tag;
			last = (m.index ?? 0) + m[0].length;
		}
		out = rebuilt + out.slice(last);
	}
	return out;
}
