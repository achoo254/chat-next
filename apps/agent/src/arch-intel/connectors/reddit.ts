/**
 * A subreddit's top posts of the day, read from Reddit's public Atom feed
 * (https://www.reddit.com/r/{sub}/top/.rss?t=day): no account, no key. Parsed
 * with safe-xml.ts like any feed; the first REDDIT_MAX_POSTS entries only.
 * The feed has no points, so social score is 0 and every new post goes to Jev
 * like a feed's entry. url = the link the post shares when it points outside
 * Reddit (the «[link]» of the entry's content), else the post's permalink;
 * the permalink is kept among the post's links either way, so the scout can
 * count the subreddit. A 429 (or 403 from Reddit's rate limiting) skips
 * Reddit until its Retry-After, else REDDIT_WAIT_MS. Top posts are not in time
 * order, so the reader keeps which ones it handled rather than trusting the
 * cursor (the newest post's time, ISO) alone.
 */
import { type ArchHttp, HTML_TEXT_MAX, textOfHtml } from "../arch-fetch.ts";
import { canonicalUrl, hostOf } from "../arch-text.ts";
import { type Connector, ConnectorError, type ConnectorPost, newestIso, type PollResult, type PollTarget, postText, postTitle, resetAt, send, statusError, timeOf } from "./connector.ts";
import { attributesOf, childOf, childrenOf, parseXml, textOf, type XmlElement, XmlRefused } from "./safe-xml.ts";

export const REDDIT_FEED = "https://www.reddit.com";
export const REDDIT_MAX_POSTS = 10;
/** A rate limit without Retry-After is waited out this long. */
export const REDDIT_WAIT_MS = 15 * 60_000;
const ACCEPT = "application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.5";

function isRedditHost(host: string): boolean {
	return host === "redd.it" || host.endsWith(".redd.it") || host === "reddit.com" || host.endsWith(".reddit.com") || host.endsWith(".redditmedia.com");
}

/** The link an entry shares: the href of the anchor right before its content's «[link]»; undefined when there is none. */
function sharedLink(html: string): string | undefined {
	const at = html.indexOf(">[link]<");
	if (at < 0) return undefined;
	const open = html.lastIndexOf("<a", at);
	if (open < 0 || at - open > 4096) return undefined;
	const href = attributesOf(html.slice(open + 2, at)).href;
	return href !== undefined ? canonicalUrl(href.replace(/&amp;/g, "&")) : undefined;
}

/** The entry's HTML without its «[link]» and «[comments]» anchors. */
function withoutFooter(html: string): string {
	return html.replace(/<a\b[^<>]{0,4096}>\s*\[(?:link|comments)\]\s*<\/a>/gi, " ");
}

function entryPost(entry: XmlElement): ConnectorPost | undefined {
	const id = textOf(childOf(entry, "id")).trim();
	const title = postTitle(textOf(childOf(entry, "title")));
	const permalink = canonicalUrl(childOf(entry, "link")?.attrs.href ?? "");
	const html = textOf(childOf(entry, "content")).slice(0, HTML_TEXT_MAX);
	const published = timeOf(textOf(childOf(entry, "published") ?? childOf(entry, "updated")));
	if (id === "" || title === "") return undefined;
	const shared = sharedLink(html);
	const url = shared !== undefined && !isRedditHost(hostOf(shared)) ? shared : permalink;
	// The content's own words, without the «submitted by … [link] [comments]» footer.
	const text = postText(textOfHtml(withoutFooter(html)).replace(/\bsubmitted by\s+\S+\s*$/i, "").trim()) || title;
	return {
		id: id.slice(0, 200),
		...(url !== undefined ? { url } : {}),
		title,
		text,
		publishedAt: published,
		socialScore: 0,
		original: true,
		...(permalink !== undefined ? { links: [permalink] } : {}),
	};
}

/** The posts of a subreddit's Atom feed, the first REDDIT_MAX_POSTS. */
export function parseRedditFeed(xml: string): ConnectorPost[] {
	const root = parseXml(xml);
	if (root.local !== "feed") throw new ConnectorError("bad_response", "not an Atom feed");
	return childrenOf(root, "entry")
		.map(entryPost)
		.filter((p): p is ConnectorPost => p !== undefined)
		.slice(0, REDDIT_MAX_POSTS);
}

export class RedditConnector implements Connector {
	readonly kind = "reddit_sub" as const;
	private limitedTill = 0;

	constructor(
		private readonly http: ArchHttp,
		private readonly now: () => number = Date.now,
	) {}

	missingCredentials(): boolean {
		return false;
	}

	limitedUntil(): number {
		return this.limitedTill > this.now() ? this.limitedTill : 0;
	}

	async poll(target: PollTarget, cursor: string | undefined, signal: AbortSignal): Promise<PollResult> {
		if (this.limitedUntil() > 0) throw new ConnectorError("rate_limited", "waiting for Reddit");
		const res = await send(this.http, { url: `${REDDIT_FEED}/r/${encodeURIComponent(target.ref)}/top/.rss?t=day`, headers: { accept: ACCEPT } }, signal);
		if (res.status === 429 || (res.status === 403 && res.headers["retry-after"] !== undefined)) {
			this.limitedTill = resetAt(res.headers["retry-after"], this.now(), true) ?? this.now() + REDDIT_WAIT_MS;
			throw new ConnectorError("rate_limited", String(res.status));
		}
		if (res.status < 200 || res.status >= 300) throw statusError(res.status);
		let posts: ConnectorPost[];
		try {
			posts = parseRedditFeed(res.body);
		} catch (err) {
			if (err instanceof XmlRefused) throw new ConnectorError("bad_response", err.why);
			throw err;
		}
		return { posts, cursor: newestIso(posts, cursor, this.now()) };
	}
}
