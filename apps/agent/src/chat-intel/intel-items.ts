/**
 * The items the reader found worth the owner's eyes, kept on the machine
 * (`chat-intel-items.json`, owner-only) until the app that shows them takes
 * them. One item per news: the same CVE set, or nearly the same words, seen in
 * more groups makes one item that counts its groups instead of a second one.
 * Only items above the digest threshold are ever kept; a message below it
 * leaves nothing behind.
 *
 * An item's id is its key in Chat's Knowledge Base, made from its content
 * (newsKey): two machines that keep the same news hand over the same key, so
 * Chat updates one entry instead of adding a second.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writePrivateFile } from "@tunelo/client";
import { type IntelBand, type IntelCategory, type IntelTrust, bandOf } from "./intel-score.ts";
import type { WatchKind } from "./intel-watchlist.ts";

export const CHAT_INTEL_ITEMS_FILE = "chat-intel-items.json";
/** Items older than this are forgotten. */
export const INTEL_KEEP_MS = 30 * 24 * 3_600_000;
/** Most items kept; the oldest go first. */
export const INTEL_MAX_ITEMS = 500;
/** Two texts this alike (share of words) are one news. */
export const SAME_NEWS = 0.7;

export interface IntelItem {
	id: string;
	firstAt: number;
	lastAt: number;
	category: IntelCategory;
	band: IntelBand;
	score: number;
	trust: IntelTrust;
	/** Sanitised, defanged, cut (intel-text.ts). */
	text: string;
	cves: string[];
	entities: string[];
	linkHosts: string[];
	/** The chats that carried it (decimal strings): "N nhóm nhắc đến" is its length. */
	chatIds: string[];
	/** Which kinds of the watchlist it touched, never the terms. */
	touched: WatchKind[];
	/** The `lastAt` the app last received; unset or older than `lastAt`: it still has to be handed over. */
	pushedAt?: number;
}

/** A judged message, before it meets the items kept. */
export interface NewItem {
	at: number;
	chatId: string;
	category: IntelCategory;
	score: number;
	/** Whether a link of the message points at a primary source. */
	sourced: boolean;
	text: string;
	cves: string[];
	entities: string[];
	linkHosts: string[];
	touched: WatchKind[];
}

function words(text: string): Set<string> {
	return new Set(
		text
			.toLowerCase()
			.split(/[^\p{L}\p{N}]+/u)
			.filter((w) => w.length >= 4),
	);
}

/**
 * The key of a news, from what makes two messages one news here: its CVE set
 * when it has one (sorted, upper case), else its words (the same words() the
 * likeness reads, sorted). 42 characters of lower-case hex with a prefix,
 * within the server's 8 to 64.
 */
export function newsKey(text: string, cves: readonly string[]): string {
	const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 40);
	if (cves.length > 0) return `c-${hash([...new Set(cves.map((c) => c.toUpperCase()))].sort().join(","))}`;
	const w = [...words(text)].sort();
	return `t-${hash(w.length > 0 ? w.join(" ") : text.toLowerCase().replace(/\s+/g, " ").trim())}`;
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
	if (a.size === 0 || b.size === 0) return 0;
	let both = 0;
	for (const w of a) if (b.has(w)) both++;
	return both / (a.size + b.size - both);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function parseItem(raw: unknown): IntelItem | undefined {
	if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.text !== "string") return undefined;
	const band = raw.band === "hot" ? "hot" : raw.band === "digest" ? "digest" : undefined;
	const category = raw.category === "own" ? "own" : raw.category === "trend" ? "trend" : undefined;
	const trust = raw.trust === "sourced" ? "sourced" : "unverified";
	if (!band || !category || typeof raw.firstAt !== "number" || typeof raw.lastAt !== "number" || typeof raw.score !== "number") return undefined;
	return { id: raw.id, firstAt: raw.firstAt, lastAt: raw.lastAt, category, band, score: raw.score, trust, text: raw.text, cves: strings(raw.cves), entities: strings(raw.entities), linkHosts: strings(raw.linkHosts), chatIds: strings(raw.chatIds), touched: strings(raw.touched) as WatchKind[], ...(typeof raw.pushedAt === "number" ? { pushedAt: raw.pushedAt } : {}) };
}

export class IntelItems {
	private readonly file: string;
	private items: IntelItem[];

	constructor(
		dataDir: string,
		private readonly log: (line: string) => void = () => undefined,
		private readonly now: () => number = Date.now,
	) {
		this.file = join(dataDir, CHAT_INTEL_ITEMS_FILE);
		this.items = this.load();
	}

	list(): readonly IntelItem[] {
		return this.items;
	}

	/** Keeps a judged message: it joins the news it repeats, or becomes an item of its own. Returns the item and whether it joined one. */
	add(input: NewItem): { item: IntelItem; merged: boolean } | undefined {
		this.prune();
		const mine = words(input.text);
		const same = this.items.find((it) => (input.cves.length > 0 && it.cves.length > 0 && input.cves.join() === it.cves.join()) || jaccard(mine, words(it.text)) >= SAME_NEWS);
		if (same) {
			const chatIds = same.chatIds.includes(input.chatId) ? same.chatIds : [...same.chatIds, input.chatId];
			const category: IntelCategory = same.category === "own" || input.category === "own" ? "own" : "trend";
			const score = Math.max(same.score, input.score);
			// Another group, or a link to the primary source, makes it sourced.
			const trust: IntelTrust = same.trust === "sourced" || input.sourced || chatIds.length >= 2 ? "sourced" : "unverified";
			const band = bandOf(category, score, trust) ?? same.band;
			const touched = [...new Set([...same.touched, ...input.touched])];
			const merged: IntelItem = { ...same, lastAt: input.at, chatIds, category, score, trust, band, touched, linkHosts: [...new Set([...same.linkHosts, ...input.linkHosts])], cves: [...new Set([...same.cves, ...input.cves])].sort(), entities: [...new Set([...same.entities, ...input.entities])].slice(0, 20) };
			this.commit(this.items.map((it) => (it === same ? merged : it)));
			return { item: merged, merged: true };
		}
		const trust: IntelTrust = input.sourced ? "sourced" : "unverified";
		const band = bandOf(input.category, input.score, trust);
		if (!band) return undefined;
		const item: IntelItem = { id: newsKey(input.text, input.cves), firstAt: input.at, lastAt: input.at, category: input.category, band, score: input.score, trust, text: input.text, cves: input.cves, entities: input.entities, linkHosts: input.linkHosts, chatIds: [input.chatId], touched: input.touched };
		this.commit([...this.items, item].slice(-INTEL_MAX_ITEMS));
		return { item, merged: false };
	}

	/** The items the app has not received yet, or received before they changed. */
	pending(): readonly IntelItem[] {
		return this.items.filter((it) => it.pushedAt !== it.lastAt);
	}

	/** Records that the app received each item as it was at `lastAt` (an item that changed since stays pending). */
	markPushed(sent: ReadonlyMap<string, number>): void {
		if (sent.size === 0) return;
		this.commit(this.items.map((it) => ({ ...it, ...(sent.has(it.id) ? { pushedAt: sent.get(it.id) ?? it.lastAt } : {}) })));
	}

	/** Removes the items the app has taken. */
	take(ids: readonly string[]): void {
		const gone = new Set(ids);
		this.commit(this.items.filter((it) => !gone.has(it.id)));
	}

	private prune(): void {
		const cutoff = this.now() - INTEL_KEEP_MS;
		if (this.items.some((it) => it.lastAt < cutoff)) this.commit(this.items.filter((it) => it.lastAt >= cutoff));
	}

	private commit(next: IntelItem[]): void {
		mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
		writePrivateFile(this.file, `${JSON.stringify({ version: 1, items: next }, null, 2)}\n`);
		this.items = next;
	}

	private load(): IntelItem[] {
		let text: string;
		try {
			text = readFileSync(this.file, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.log(`chat intel: ${CHAT_INTEL_ITEMS_FILE} not read (${(err as Error).message})`);
			return [];
		}
		try {
			const raw = JSON.parse(text) as unknown;
			return (isRecord(raw) && Array.isArray(raw.items) ? raw.items : []).flatMap((e) => {
				const it = parseItem(e);
				return it ? [it] : [];
			});
		} catch {
			this.log(`chat intel: ${CHAT_INTEL_ITEMS_FILE} is not valid JSON, starting empty`);
			return [];
		}
	}
}
