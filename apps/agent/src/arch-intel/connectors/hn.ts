/**
 * Hacker News stories matching a source's query, through Algolia's public
 * search (no key): stories with at least HN_MIN_POINTS points created after a
 * look-back before the cursor. A story climbs to its points over hours, so the
 * look-back lets one created before the cursor still come once it qualifies;
 * the reader keeps which stories it already handled. The cursor is the newest
 * story's creation time (ISO, as every connector's). social score = points + comments;
 * url = the story's link, else its Hacker News page.
 */
import type { ArchHttp } from "../arch-fetch.ts";
import { canonicalUrl } from "../arch-text.ts";
import { type Connector, ConnectorError, type ConnectorPost, isoCursor, isRecord, jsonOf, newestIso, num, type PollResult, type PollTarget, postText, postTitle, send, statusError, str } from "./connector.ts";

export const HN_SEARCH = "https://hn.algolia.com/api/v1/search_by_date";
export const HN_MIN_POINTS = 50;
/** How far before the cursor stories are asked for again (they gain points late). */
export const HN_LOOKBACK_S = 24 * 60 * 60;
const HITS = 30;

function hitPost(hit: unknown): ConnectorPost | undefined {
	if (!isRecord(hit)) return undefined;
	const id = str(hit.objectID);
	const title = postTitle(str(hit.title));
	const created = num(hit.created_at_i);
	if (!/^\d{1,12}$/.test(id) || title === "" || created <= 0) return undefined;
	const url = canonicalUrl(str(hit.url)) ?? `https://news.ycombinator.com/item?id=${id}`;
	const text = postText(str(hit.story_text)) || title;
	return { id, url, title, text, publishedAt: created * 1000, socialScore: Math.max(0, Math.round(num(hit.points) + num(hit.num_comments))), original: true };
}

export class HnConnector implements Connector {
	readonly kind = "hn_query" as const;

	constructor(
		private readonly http: ArchHttp,
		private readonly now: () => number = Date.now,
	) {}

	missingCredentials(): boolean {
		return false;
	}

	limitedUntil(): number {
		return 0;
	}

	async poll(target: PollTarget, cursor: string | undefined, signal: AbortSignal): Promise<PollResult> {
		const from = isoCursor(cursor);
		// First look (or a sample): the last day.
		const after = Math.max(0, Math.floor((from ?? this.now()) / 1000) - HN_LOOKBACK_S);
		const url = new URL(HN_SEARCH);
		url.searchParams.set("query", target.ref.slice(0, 200));
		url.searchParams.set("tags", "story");
		url.searchParams.set("numericFilters", `created_at_i>${after},points>=${HN_MIN_POINTS}`);
		url.searchParams.set("hitsPerPage", String(HITS));
		const res = await send(this.http, { url: url.toString(), headers: { accept: "application/json" } }, signal);
		if (res.status < 200 || res.status >= 300) throw statusError(res.status);
		const raw = jsonOf(res);
		if (!isRecord(raw) || !Array.isArray(raw.hits)) throw new ConnectorError("bad_response", "no hits");
		const posts = raw.hits.map(hitPost).filter((p): p is ConnectorPost => p !== undefined);
		return { posts, cursor: newestIso(posts, cursor, this.now()) };
	}
}
