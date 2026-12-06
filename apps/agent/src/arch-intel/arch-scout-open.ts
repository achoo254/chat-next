/**
 * Where the source scout finds candidates beyond Telegram, from what the kept
 * items keep pointing at (arch-seen-refs.ts, ARCH_REF_MIN_HITS times in two
 * weeks):
 * - a site whose articles keep being kept: its home page is fetched (through
 *   arch-fetch.ts's guard) and its feed taken from
 *   `<link rel="alternate" type="application/rss+xml|atom+xml">`;
 * - a GitHub repository kept items keep linking into: its releases;
 * - a Bluesky account kept posts were reposted from or keep naming, only when
 *   the machine has the owner's Bluesky app password;
 * - a subreddit kept Reddit posts keep coming from.
 * Hacker News searches are never proposed: the owner adds them. Anything Chat
 * already lists (in any state) is left out; a ref tried is counted again from
 * zero, so a site without a feed is not fetched again every day.
 */
import { type ArchHttp, textOfHtml } from "./arch-fetch.ts";
import type { ArchSourceKind } from "./arch-remote.ts";
import type { ArchSeenRefs, SeenRefKind } from "./arch-seen-refs.ts";
import { cut, hostOf } from "./arch-text.ts";
import { archRefOf, refKey } from "./connectors/arch-ref.ts";
import { CONNECTOR_USER_AGENT } from "./connectors/connector.ts";
import type { ConnectorSet } from "./connectors/connector-set.ts";

/** Most candidates of the open networks sampled in one run. */
export const ARCH_SCOUT_MAX_OPEN_SAMPLES = 8;
/** Most home pages fetched in one run to find a feed. */
export const ARCH_SCOUT_MAX_FEED_LOOKUPS = 8;
const TITLE_MAX = 120;

export type OpenKind = Exclude<ArchSourceKind, "telegram">;

/** A candidate found, with the count it came from (started again once it was tried). */
export interface OpenFound {
	kind: OpenKind;
	ref: string;
	title: string;
	seen: { kind: SeenRefKind; ref: string };
}

const FEED_TYPES = /^application\/(rss|atom)\+xml$/i;

/** The feed a home page announces (the first `<link rel="alternate">` of an RSS or Atom type) and the page's title. */
export function feedLinkOf(html: string, base: string): { url: string; title: string } | undefined {
	const head = html.slice(0, 200_000);
	for (const m of head.matchAll(/<link\b[^>]*>/gi)) {
		const tag = m[0];
		const attr = (name: string) => new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
		const val = (name: string) => {
			const a = attr(name);
			return (a?.[2] ?? a?.[3] ?? a?.[4] ?? "").trim();
		};
		if (!val("rel").toLowerCase().split(/\s+/).includes("alternate") || !FEED_TYPES.test(val("type"))) continue;
		const href = val("href").replace(/&amp;/g, "&");
		let url: URL;
		try {
			url = new URL(href, base);
		} catch {
			continue;
		}
		if (url.protocol !== "https:" && url.protocol !== "http:") continue;
		const title = textOfHtml(/<title[^>]*>([\s\S]{0,600}?)<\/title>/i.exec(head)?.[1] ?? "").replace(/\s+/g, " ").trim();
		return { url: url.toString(), title };
	}
	return undefined;
}

export interface OpenScoutDeps {
	seenRefs: ArchSeenRefs;
	connectors: ConnectorSet;
	http: ArchHttp;
	log: (line: string) => void;
}

/** Whether any count reached a candidate (no network is asked). */
export function hasOpenLeads(seen: ArchSeenRefs): boolean {
	return (["rss_host", "github_repo", "bluesky_actor", "reddit_sub"] as const).some((k) => seen.frequent(k).length > 0);
}

/** Finds the feed of a site's home page; undefined when it announces none or cannot be read. */
async function findFeed(deps: OpenScoutDeps, host: string, signal: AbortSignal): Promise<{ url: string; title: string } | undefined> {
	try {
		const res = await deps.http(
			{ url: `https://${host}/`, headers: { accept: "text/html", "user-agent": CONNECTOR_USER_AGENT }, readable: (t) => /^text\/html|^application\/xhtml\+xml/.test(t) },
			{ signal },
		);
		if (res.status < 200 || res.status >= 300) return undefined;
		return feedLinkOf(res.body, res.url);
	} catch (err) {
		deps.log(`architecture: a site's home page could not be read (${(err as Error).message.slice(0, 120)})`);
		return undefined;
	}
}

/** Candidates of the open networks, at most ARCH_SCOUT_MAX_OPEN_SAMPLES, none Chat already lists. */
export async function discoverOpen(deps: OpenScoutDeps, known: ReadonlyArray<{ kind: ArchSourceKind; ref: string }>, signal: AbortSignal): Promise<OpenFound[]> {
	const keys = new Set(known.map((k) => refKey(k.kind, k.ref)));
	const rssHosts = new Set(known.filter((k) => k.kind === "rss").map((k) => hostOf(k.ref.trim().toLowerCase())));
	const out: OpenFound[] = [];
	const full = () => out.length >= ARCH_SCOUT_MAX_OPEN_SAMPLES;
	const push = (kind: OpenKind, raw: string, title: string, seen: OpenFound["seen"]) => {
		const ref = archRefOf(kind, raw);
		if (ref === undefined || keys.has(refKey(kind, ref))) {
			deps.seenRefs.forget(seen.kind, seen.ref);
			return;
		}
		keys.add(refKey(kind, ref));
		out.push({ kind, ref, title: cut(title || ref, TITLE_MAX), seen });
	};
	for (const repo of deps.seenRefs.frequent("github_repo")) {
		if (full()) break;
		push("github_repo", repo, repo, { kind: "github_repo", ref: repo });
	}
	for (const sub of deps.seenRefs.frequent("reddit_sub")) {
		if (full()) break;
		push("reddit_sub", sub, `r/${sub}`, { kind: "reddit_sub", ref: sub });
	}
	if (deps.connectors.get("bluesky_actor")?.missingCredentials() === false) {
		for (const actor of deps.seenRefs.frequent("bluesky_actor")) {
			if (full()) break;
			push("bluesky_actor", actor, actor, { kind: "bluesky_actor", ref: actor });
		}
	}
	let lookups = 0;
	for (const host of deps.seenRefs.frequent("rss_host")) {
		if (full() || lookups >= ARCH_SCOUT_MAX_FEED_LOOKUPS) break;
		const seen = { kind: "rss_host" as const, ref: host };
		if (rssHosts.has(host)) {
			deps.seenRefs.forget(seen.kind, seen.ref);
			continue;
		}
		lookups++;
		const feed = await findFeed(deps, host, signal);
		if (feed === undefined) {
			deps.seenRefs.forget(seen.kind, seen.ref);
			continue;
		}
		push("rss", feed.url, feed.title || host, seen);
	}
	return out;
}
