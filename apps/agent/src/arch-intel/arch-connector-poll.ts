/**
 * How the Architecture reader paces and filters the open-network sources
 * (connectors/): how often each kind is polled, the cheap filter a post must
 * pass before Jev is asked about it, and what the reader remembers of each
 * source between looks (the posts it handled, on disk: arch-connector-seen.json).
 *
 * - RSS and GitHub releases: every 30 minutes; every new entry goes to Jev,
 *   the newest ARCH_FEED_MAX_PER_POLL of a poll only.
 * - Reddit (its public feed of the day's top posts, without points): every 15
 *   minutes; every post not handled yet goes to Jev, ARCH_FEED_MAX_PER_POLL at
 *   most a poll.
 * - Hacker News, Bluesky: every 15 minutes; a post goes to Jev when it names
 *   one of the owner's interest names, or its social score reaches the kind's
 *   threshold (HN points + comments ≥ 100, Bluesky likes + reposts ≥ 20).
 * Top lists and points change after a post appears, so for Hacker News,
 * Bluesky and Reddit a post not handled yet is looked at again while the
 * network still lists it, even when older than the cursor (each post is
 * counted as seen once, weighed once).
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFile } from "@tunelo/client";
import { mentionsInterest } from "./arch-profile.ts";
import type { ArchSourceKind } from "./arch-remote.ts";
import type { ConnectorPost } from "./connectors/connector.ts";

const MINUTE = 60_000;

export const CONNECTOR_POLL_MS: Readonly<Record<Exclude<ArchSourceKind, "telegram">, number>> = {
	rss: 30 * MINUTE,
	github_repo: 30 * MINUTE,
	hn_query: 15 * MINUTE,
	bluesky_actor: 15 * MINUTE,
	reddit_sub: 15 * MINUTE,
};

/** Lowest social score that sends a post to Jev without naming an interest; kinds without one send every post. */
export const PREFILTER_MIN_SOCIAL: Readonly<Partial<Record<ArchSourceKind, number>>> = {
	hn_query: 100,
	bluesky_actor: 20,
};

/** Most entries of one RSS or GitHub poll sent to Jev (the newest). */
export const ARCH_FEED_MAX_PER_POLL = 10;
/** Questions of each minute an open-network source leaves to Telegram's sources (6 a minute in all). */
export const ARCH_TELEGRAM_JEV_RESERVE = 3;
/** Most open-network sources polled in one look (one after the other); the rest wait for the next look. */
export const ARCH_CONNECTOR_POLLS_PER_LOOK = 6;
/** Post ids remembered per source. */
const MEMORY_MAX = 500;

/** Whether a kind's posts not handled yet are looked at again while the network lists them (lists not in time order, or points that grow). */
export function revisits(kind: ArchSourceKind): boolean {
	return kind === "hn_query" || kind === "bluesky_actor" || kind === "reddit_sub";
}

/** Whether a poll of a kind sends only its newest ARCH_FEED_MAX_PER_POLL posts to Jev (kinds without a social filter). */
export function capsPerPoll(kind: ArchSourceKind): boolean {
	return PREFILTER_MIN_SOCIAL[kind] === undefined;
}

/** Whether a post is worth a question to Jev. */
export function passesPrefilter(kind: ArchSourceKind, post: ConnectorPost, interests: readonly string[]): boolean {
	const min = PREFILTER_MIN_SOCIAL[kind];
	if (min === undefined) return true;
	return post.socialScore >= min || mentionsInterest(`${post.title ?? ""}\n${post.text}`, interests);
}

/** The key a post id is remembered by: short, fixed length, so the file stays small whatever the ids. */
function idKey(id: string): string {
	return createHash("sha256").update(id).digest("hex").slice(0, 16);
}

/** A set of post ids that forgets its oldest past MEMORY_MAX. */
class RecentIds {
	private readonly ids = new Set<string>();

	constructor(
		private readonly changed: () => void,
		initial: readonly string[] = [],
	) {
		for (const k of initial.slice(-MEMORY_MAX)) this.ids.add(k);
	}

	has(id: string): boolean {
		return this.ids.has(idKey(id));
	}

	add(id: string): void {
		const k = idKey(id);
		this.ids.delete(k);
		this.ids.add(k);
		if (this.ids.size > MEMORY_MAX) {
			const oldest = this.ids.values().next().value;
			if (oldest !== undefined) this.ids.delete(oldest);
		}
		this.changed();
	}

	delete(id: string): void {
		if (this.ids.delete(idKey(id))) this.changed();
	}

	keys(): string[] {
		return [...this.ids];
	}
}

/** What the reader remembers of one source between looks (kept on disk, so a restart does not read a post twice). */
export class SourceMemory {
	/** Posts done with: weighed, left out, or not worth it for good. */
	readonly handled: RecentIds;
	/** Posts counted as seen. */
	readonly counted: RecentIds;
	/** Remembers this source's posts (read from disk or polled): ones older than the cursor may be looked at again. */
	warm: boolean;
	/** When the last poll ended (Unix ms); 0 before the first. */
	polledAt = 0;

	constructor(changed: () => void, saved?: { handled: string[]; counted: string[] }) {
		this.handled = new RecentIds(changed, saved?.handled);
		this.counted = new RecentIds(changed, saved?.counted);
		this.warm = saved !== undefined;
	}
}

/** The posts handled per source, in tunelo's data folder (owner-only). */
export const ARCH_CONNECTOR_SEEN_FILE = "arch-connector-seen.json";

export class ConnectorPolls {
	private sources: Map<number, SourceMemory> | undefined;
	private dirty = false;

	/** `dataDir` undefined: in memory only. */
	constructor(
		private readonly dataDir?: string,
		private readonly log: (line: string) => void = () => undefined,
	) {}

	private file(): string | undefined {
		return this.dataDir === undefined ? undefined : join(this.dataDir, ARCH_CONNECTOR_SEEN_FILE);
	}

	private all(): Map<number, SourceMemory> {
		if (this.sources !== undefined) return this.sources;
		const out = new Map<number, SourceMemory>();
		const file = this.file();
		if (file !== undefined) {
			try {
				const raw = JSON.parse(readFileSync(file, "utf8")) as { sources?: unknown };
				const list = typeof raw.sources === "object" && raw.sources !== null ? (raw.sources as Record<string, unknown>) : {};
				const keys = (v: unknown): string[] => (Array.isArray(v) ? v.filter((k): k is string => typeof k === "string" && /^[0-9a-f]{16}$/.test(k)) : []);
				for (const [id, v] of Object.entries(list)) {
					const n = Number(id);
					if (!Number.isSafeInteger(n) || n <= 0 || typeof v !== "object" || v === null) continue;
					const saved = v as { handled?: unknown; counted?: unknown };
					out.set(n, new SourceMemory(() => (this.dirty = true), { handled: keys(saved.handled), counted: keys(saved.counted) }));
				}
			} catch {
				// No file yet, or a broken one: the cursors alone say what is new.
			}
		}
		this.sources = out;
		return out;
	}

	of(id: number): SourceMemory {
		const all = this.all();
		let m = all.get(id);
		if (m === undefined) {
			m = new SourceMemory(() => (this.dirty = true));
			all.set(id, m);
		}
		return m;
	}

	/** Whether a source of `kind` is due to be polled at `now`. */
	due(id: number, kind: Exclude<ArchSourceKind, "telegram">, now: number): boolean {
		const at = this.all().get(id)?.polledAt ?? 0;
		return at === 0 || now - at >= CONNECTOR_POLL_MS[kind];
	}

	/** Writes what changed; sources no longer listed (`listed`) are forgotten. */
	save(listed: ReadonlySet<number>): void {
		const all = this.all();
		for (const id of [...all.keys()]) {
			if (!listed.has(id)) {
				all.delete(id);
				this.dirty = true;
			}
		}
		const file = this.file();
		if (!this.dirty || file === undefined || this.dataDir === undefined) return;
		const sources = Object.fromEntries([...all.entries()].map(([id, m]) => [String(id), { handled: m.handled.keys(), counted: m.counted.keys() }]));
		try {
			mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
			writePrivateFile(file, `${JSON.stringify({ version: 1, sources })}\n`);
			this.dirty = false;
		} catch (err) {
			this.log(`architecture: ${ARCH_CONNECTOR_SEEN_FILE} not written (${(err as Error).message})`);
		}
	}
}
