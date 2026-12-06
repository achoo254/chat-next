/**
 * What the kept items keep pointing at, for the source scout: the hosts of
 * their articles (a site worth following by its feed), the GitHub
 * repositories they link into, and the Bluesky accounts and subreddits they
 * come from or name (a repost's author, a crosspost's subreddit, a profile or
 * subreddit link). Each kept item counts once per ref; only the last
 * ARCH_REF_WINDOW_MS count. Kept on disk (`arch-scout-refs.json`, owner-only),
 * so a restart does not lose two weeks of counting. Nothing here goes to Chat
 * or Jev: the scout reads it to choose what to sample.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFile } from "@tunelo/client";
import { blueskyActorOf, githubRepoOf, subredditOf } from "./connectors/arch-ref.ts";
import { hostOf } from "./arch-text.ts";

export const ARCH_SCOUT_REFS_FILE = "arch-scout-refs.json";
export const ARCH_REF_WINDOW_MS = 14 * 24 * 60 * 60_000;
/** Seen in this many kept items within the window: a candidate. */
export const ARCH_REF_MIN_HITS = 3;
const MAX_REFS = 500;
const MAX_HITS = 20;

export type SeenRefKind = "rss_host" | "github_repo" | "bluesky_actor" | "reddit_sub";
const KINDS: readonly SeenRefKind[] = ["rss_host", "github_repo", "bluesky_actor", "reddit_sub"];

/** Hosts that are never a site's own feed: the networks read by their own connectors, and the big platforms. */
const NOT_FEED_HOSTS = [
	"github.com", "gist.github.com", "reddit.com", "redd.it", "bsky.app", "news.ycombinator.com", "t.me", "telegram.me", "youtube.com", "youtu.be",
	"x.com", "twitter.com", "linkedin.com", "facebook.com", "instagram.com", "threads.net", "medium.com", "google.com", "docs.google.com",
	"drive.google.com", "apple.com", "apps.apple.com", "play.google.com", "discord.gg", "discord.com",
];

function feedHost(url: string): string | undefined {
	const host = hostOf(url);
	if (host === "" || /^[\d.]+$/.test(host) || host.includes(":")) return undefined;
	return NOT_FEED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`)) ? undefined : host;
}

interface Hit {
	/** The kept item's key. */
	item: string;
	at: number;
}

/** A kept item as the scout counts it. */
export interface KeptRef {
	itemKey: string;
	/** "" when the item has no article. */
	primaryUrl: string;
	/** Every link of the post. */
	links: readonly string[];
	/** Who wrote it, when that is another source of a kind the scout proposes. */
	author?: { kind: string; ref: string };
}

export class ArchSeenRefs {
	private hits: Map<string, Hit[]> | undefined;
	private dirty = false;

	constructor(
		private readonly dataDir: string,
		private readonly now: () => number = Date.now,
		private readonly log: (line: string) => void = () => undefined,
	) {}

	private file(): string {
		return join(this.dataDir, ARCH_SCOUT_REFS_FILE);
	}

	private all(): Map<string, Hit[]> {
		if (this.hits !== undefined) return this.hits;
		const out = new Map<string, Hit[]>();
		try {
			const raw = JSON.parse(readFileSync(this.file(), "utf8")) as { refs?: unknown };
			for (const [key, list] of Object.entries(typeof raw.refs === "object" && raw.refs !== null ? raw.refs : {})) {
				if (!Array.isArray(list)) continue;
				const hits = list.flatMap((h: unknown) => {
					const v = h as Partial<Hit> | null;
					return typeof v?.item === "string" && typeof v.at === "number" ? [{ item: v.item.slice(0, 64), at: v.at }] : [];
				});
				if (hits.length > 0) out.set(key, hits);
			}
		} catch {
			// No file yet, or a broken one: counting starts again.
		}
		this.hits = out;
		return out;
	}

	private add(kind: SeenRefKind, ref: string, item: string): void {
		const key = `${kind}:${ref}`;
		const all = this.all();
		const list = all.get(key) ?? [];
		if (list.some((h) => h.item === item)) return;
		list.push({ item, at: this.now() });
		all.set(key, list.slice(-MAX_HITS));
		this.dirty = true;
	}

	/** Counts what one kept item points at. */
	noteKept(it: KeptRef): void {
		const links = [...new Set([it.primaryUrl, ...it.links].filter((l) => l !== ""))];
		if (it.primaryUrl !== "") {
			const host = feedHost(it.primaryUrl);
			if (host !== undefined) this.add("rss_host", host, it.itemKey);
		}
		for (const link of links) {
			const repo = githubRepoOf(link);
			if (repo !== undefined) this.add("github_repo", repo, it.itemKey);
			const actor = blueskyActorOf(link);
			if (actor !== undefined) this.add("bluesky_actor", actor, it.itemKey);
			const sub = subredditOf(link);
			if (sub !== undefined) this.add("reddit_sub", sub, it.itemKey);
		}
		if (it.author !== undefined && (it.author.kind === "bluesky_actor" || it.author.kind === "reddit_sub")) this.add(it.author.kind, it.author.ref, it.itemKey);
	}

	/** Refs of a kind seen in at least `min` kept items within the window, most seen first. */
	frequent(kind: SeenRefKind, min = ARCH_REF_MIN_HITS): string[] {
		this.prune();
		return [...this.all().entries()]
			.filter(([key, hits]) => key.startsWith(`${kind}:`) && hits.length >= min)
			.sort((a, b) => b[1].length - a[1].length)
			.map(([key]) => key.slice(kind.length + 1));
	}

	/** Starts a ref's count again (it was tried: proposed, or found to have nothing to follow). */
	forget(kind: SeenRefKind, ref: string): void {
		if (this.all().delete(`${kind}:${ref}`)) this.dirty = true;
	}

	private prune(): void {
		const cutoff = this.now() - ARCH_REF_WINDOW_MS;
		const all = this.all();
		for (const [key, hits] of all) {
			const kept = hits.filter((h) => h.at > cutoff);
			if (kept.length === hits.length) continue;
			this.dirty = true;
			if (kept.length === 0) all.delete(key);
			else all.set(key, kept);
		}
		if (all.size > MAX_REFS) {
			// The refs seen least recently go first.
			const order = [...all.entries()].sort((a, b) => Math.max(...a[1].map((h) => h.at)) - Math.max(...b[1].map((h) => h.at)));
			for (const [key] of order.slice(0, all.size - MAX_REFS)) all.delete(key);
			this.dirty = true;
		}
	}

	/** Writes the counts when they changed. */
	save(): void {
		if (!this.dirty) return;
		this.prune();
		const refs = Object.fromEntries([...this.all().entries()].filter(([key]) => KINDS.some((k) => key.startsWith(`${k}:`))));
		try {
			mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
			writePrivateFile(this.file(), `${JSON.stringify({ version: 1, refs })}\n`);
			this.dirty = false;
		} catch (err) {
			this.log(`architecture: ${ARCH_SCOUT_REFS_FILE} not written (${(err as Error).message})`);
		}
	}
}
