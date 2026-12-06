/**
 * How the Architecture reader paces and filters the open-network sources
 * (connectors/): how often each kind is polled, the cheap filter a post must
 * pass before Jev is asked about it, and what the reader remembers of each
 * source between looks (in memory only: a restart trusts the cursor alone).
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
/** Most open-network sources polled in one look (one after the other); the rest wait for the next look. */
export const ARCH_CONNECTOR_POLLS_PER_LOOK = 6;
/** Post ids remembered per source. */
const MEMORY_MAX = 1_000;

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

/** A set of ids that forgets its oldest past MEMORY_MAX. */
class RecentIds {
	private readonly ids = new Set<string>();

	has(id: string): boolean {
		return this.ids.has(id);
	}

	add(id: string): void {
		this.ids.delete(id);
		this.ids.add(id);
		if (this.ids.size > MEMORY_MAX) {
			const oldest = this.ids.values().next().value;
			if (oldest !== undefined) this.ids.delete(oldest);
		}
	}

	delete(id: string): void {
		this.ids.delete(id);
	}
}

/** What the reader remembers of one source between looks. */
export class SourceMemory {
	/** Posts done with: weighed, left out, or not worth it for good. */
	readonly handled = new RecentIds();
	/** Posts counted as seen. */
	readonly counted = new RecentIds();
	/** Polled since the process started: posts older than the cursor may be looked at again. */
	warm = false;
	/** When the last poll ended (Unix ms); 0 before the first. */
	polledAt = 0;
}

export class ConnectorPolls {
	private readonly sources = new Map<number, SourceMemory>();

	of(id: number): SourceMemory {
		let m = this.sources.get(id);
		if (m === undefined) {
			m = new SourceMemory();
			this.sources.set(id, m);
		}
		return m;
	}

	/** Whether a source of `kind` is due to be polled at `now`. */
	due(id: number, kind: Exclude<ArchSourceKind, "telegram">, now: number): boolean {
		const at = this.sources.get(id)?.polledAt ?? 0;
		return at === 0 || now - at >= CONNECTOR_POLL_MS[kind];
	}
}
