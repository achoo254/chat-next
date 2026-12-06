/**
 * RSS 2.0 and Atom feeds. The feed is asked for with the ETag and
 * Last-Modified of its last answer whose entries the reader all handled
 * (commit; kept in memory: a restart asks once in full), so an unchanged feed
 * costs a 304 and a look stopped midway never hides the rest behind one. The cursor is the publication time
 * of the newest entry (ISO); entries are returned as the feed lists them and
 * the reader keeps the newer ones. Parsed with safe-xml.ts: a feed with a
 * document type declaration is refused, nothing is ever expanded.
 */
import { type ArchHttp, HTML_TEXT_MAX, textOfHtml } from "../arch-fetch.ts";
import { canonicalUrl } from "../arch-text.ts";
import { type Connector, ConnectorError, type ConnectorPost, newestIso, type PollOptions, type PollResult, type PollTarget, postText, postTitle, send, statusError, timeOf } from "./connector.ts";
import { childOf, childrenOf, parseXml, textOf, type XmlElement, XmlRefused } from "./safe-xml.ts";

const ACCEPT = "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.5";
/** Most entries read of one feed. */
export const RSS_MAX_ENTRIES = 50;

/** A feed's validators, as its last answer gave them. */
interface Validators {
	etag?: string;
	lastModified?: string;
}

/** The text of an element that may hold escaped HTML (description, content, summary). */
function htmlTextOf(el: XmlElement | undefined): string {
	const raw = textOf(el).slice(0, HTML_TEXT_MAX);
	return /<[a-z!/][^<>]{0,2000}>/i.test(raw) ? textOfHtml(raw) : raw;
}

/** An Atom entry's link: rel alternate (or none), else the first one. */
function atomLink(entry: XmlElement): string {
	const links = childrenOf(entry, "link");
	const alt = links.find((l) => (l.attrs.rel ?? "alternate") === "alternate") ?? links[0];
	return alt?.attrs.href ?? "";
}

function rssItem(item: XmlElement, base: string): ConnectorPost | undefined {
	const link = absolute(textOf(childOf(item, "link")).trim(), base);
	const guid = textOf(childOf(item, "guid")).trim();
	const title = postTitle(htmlTextOf(childOf(item, "title")));
	const body = htmlTextOf(childOf(item, "encoded") ?? childOf(item, "description"));
	const date = textOf(childOf(item, "pubdate") ?? childOf(item, "date") ?? childOf(item, "updated")).trim();
	return entryPost(guid || link || title, link, title, body, timeOf(date));
}

function atomEntry(entry: XmlElement, base: string): ConnectorPost | undefined {
	const link = absolute(atomLink(entry), base);
	const id = textOf(childOf(entry, "id")).trim();
	const title = postTitle(htmlTextOf(childOf(entry, "title")));
	const body = htmlTextOf(childOf(entry, "content") ?? childOf(entry, "summary"));
	const date = textOf(childOf(entry, "published") ?? childOf(entry, "updated")).trim();
	return entryPost(id || link || title, link, title, body, timeOf(date));
}

function entryPost(id: string, link: string | undefined, title: string, body: string, publishedAt: number): ConnectorPost | undefined {
	const text = postText(body);
	if (id === "" || (title === "" && text === "")) return undefined;
	return { id: id.slice(0, 500), ...(link !== undefined ? { url: link } : {}), ...(title !== "" ? { title } : {}), text: text || title, publishedAt, socialScore: 0, original: true };
}

/** A link of the feed as an absolute canonical URL; undefined when it is none. */
function absolute(raw: string, base: string): string | undefined {
	if (raw === "") return undefined;
	try {
		return canonicalUrl(new URL(raw, base).toString());
	} catch {
		return undefined;
	}
}

/** The entries of an RSS 2.0, RSS 1.0 (RDF) or Atom document; throws XmlRefused or bad_response. */
export function parseFeed(xml: string, base: string): ConnectorPost[] {
	const root = parseXml(xml);
	let posts: (ConnectorPost | undefined)[];
	if (root.local === "feed") posts = childrenOf(root, "entry").map((e) => atomEntry(e, base));
	else if (root.local === "rss") posts = childrenOf(childOf(root, "channel") ?? root, "item").map((e) => rssItem(e, base));
	else if (root.local === "rdf") posts = childrenOf(root, "item").map((e) => rssItem(e, base));
	else throw new ConnectorError("bad_response", "not a feed");
	return posts.filter((p): p is ConnectorPost => p !== undefined).slice(0, RSS_MAX_ENTRIES);
}

export class RssConnector implements Connector {
	readonly kind = "rss" as const;
	/** What the last fully handled poll of each feed answered with. */
	private readonly validators = new Map<string, Validators>();
	/** What the last poll answered with, until the reader handled every entry of it (commit). */
	private readonly pending = new Map<string, Validators>();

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

	commit(target: PollTarget): void {
		const next = this.pending.get(target.ref);
		if (next === undefined) return;
		this.pending.delete(target.ref);
		this.validators.set(target.ref, next);
	}

	async poll(target: PollTarget, cursor: string | undefined, signal: AbortSignal, opts: PollOptions = {}): Promise<PollResult> {
		const url = target.ref;
		// A sample asks in full; so does a poll whose last answer was not wholly handled (no validator was kept).
		const known = opts.sample === true ? {} : (this.validators.get(url) ?? {});
		const headers: Record<string, string> = { accept: ACCEPT };
		if (known.etag !== undefined) headers["if-none-match"] = known.etag;
		if (known.lastModified !== undefined) headers["if-modified-since"] = known.lastModified;
		const res = await send(this.http, { url, headers }, signal);
		if (res.status === 304) return { posts: [], cursor };
		if (res.status < 200 || res.status >= 300) throw statusError(res.status);
		let posts: ConnectorPost[];
		try {
			posts = parseFeed(res.body, res.url);
		} catch (err) {
			if (err instanceof XmlRefused) throw new ConnectorError("bad_response", err.why);
			throw err;
		}
		const next: Validators = {};
		if (res.headers.etag !== undefined) next.etag = res.headers.etag.slice(0, 200);
		if (res.headers["last-modified"] !== undefined) next.lastModified = res.headers["last-modified"].slice(0, 100);
		if (opts.sample !== true) this.pending.set(url, next);
		return { posts, cursor: newestIso(posts, cursor, this.now()) };
	}
}
