// Each open-network connector against a recorded answer: it parses the posts,
// moves its cursor to the newest one, and turns HTTP errors and rate limits
// into short codes (a rate-limited network is not asked again before its
// reset). The feed reader refuses a document type declaration, so an entity
// is never expanded. Bluesky asks nothing without the owner's app password.
import { describe, expect, test } from "vitest";
import type { CredentialSource } from "../../src/arch-intel/connectors/arch-credentials.ts";
import { BlueskyConnector } from "../../src/arch-intel/connectors/bluesky.ts";
import { ConnectorError } from "../../src/arch-intel/connectors/connector.ts";
import { GitHubReleasesConnector } from "../../src/arch-intel/connectors/github-releases.ts";
import { HN_MIN_POINTS, HnConnector } from "../../src/arch-intel/connectors/hn.ts";
import { REDDIT_MAX_POSTS, RedditConnector } from "../../src/arch-intel/connectors/reddit.ts";
import { parseFeed, RssConnector } from "../../src/arch-intel/connectors/rss.ts";
import { parseXml, XmlRefused } from "../../src/arch-intel/connectors/safe-xml.ts";
import { ATOM_FEED, fakeHttp, RSS_FEED, signal } from "./connector-fakes.ts";

async function codeOf(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (err) {
		if (err instanceof ConnectorError) return err.code;
		throw err;
	}
	throw new Error("no error");
}

describe("safe XML", () => {
	test("a DOCTYPE or an entity declaration refuses the document", () => {
		const bomb = `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;">]><rss><channel><item><title>&lol2;</title></item></channel></rss>`;
		expect(() => parseXml(bomb)).toThrow(XmlRefused);
		expect(() => parseXml(`<rss><!ENTITY x SYSTEM "file:///etc/passwd"></rss>`)).toThrow(XmlRefused);
	});

	test("only the predefined entities are read back; others stay as written", () => {
		const root = parseXml(`<a>&lt;b&gt; &amp; &#65; &#x42; &unknown; &lol2;</a>`);
		expect(root.children.join("")).toBe("<b> & A B &unknown; &lol2;");
	});

	test("too deep a tree is refused", () => {
		expect(() => parseXml(`${"<a>".repeat(100)}${"</a>".repeat(100)}`)).toThrow(XmlRefused);
	});
});

describe("RSS and Atom", () => {
	test("parses RSS 2.0 and Atom entries", () => {
		const rss = parseFeed(RSS_FEED, "https://blog.example.com/feed.xml");
		expect(rss.map((p) => [p.id, p.url, p.title])).toEqual([
			["https://blog.example.com/pooling", "https://blog.example.com/pooling", "Connection pooling with pgx & PgBouncer"],
			["rl-1", "https://blog.example.com/rate-limiting", "Rate limiting at the edge"],
		]);
		expect(rss[0]?.text).toMatch(/^How we sized pools ?\.$/);
		expect(rss[1]?.publishedAt).toBe(Date.UTC(2026, 11, 2, 10));
		const atom = parseFeed(ATOM_FEED, "https://atom.example.com/feed");
		expect(atom).toMatchObject([{ id: "tag:example.com,2026:1", url: "https://atom.example.com/design-systems", title: "Design systems at scale", text: "Tokens, components and governance." }]);
	});

	test("moves the cursor to the newest entry and asks again with ETag and Last-Modified", async () => {
		const { http, requests } = fakeHttp((req) =>
			req.headers?.["if-none-match"] === '"v1"' ? { status: 304 } : { body: RSS_FEED, contentType: "application/rss+xml", headers: { etag: '"v1"', "last-modified": "Wed, 02 Dec 2026 10:00:00 GMT" } },
		);
		const rss = new RssConnector(http);
		const first = await rss.poll({ ref: "https://blog.example.com/feed.xml" }, undefined, signal);
		expect(first.posts).toHaveLength(2);
		expect(first.cursor).toBe("2026-12-02T10:00:00.000Z");
		// Not committed yet (the reader had not handled every entry): asked in full again.
		await rss.poll({ ref: "https://blog.example.com/feed.xml" }, first.cursor, signal);
		expect(requests[1]?.headers?.["if-none-match"]).toBeUndefined();
		rss.commit({ ref: "https://blog.example.com/feed.xml" });
		const again = await rss.poll({ ref: "https://blog.example.com/feed.xml" }, first.cursor, signal);
		expect(again).toEqual({ posts: [], cursor: first.cursor });
		expect(requests[2]?.headers).toMatchObject({ "if-none-match": '"v1"', "if-modified-since": "Wed, 02 Dec 2026 10:00:00 GMT" });
		// A sample never asks conditionally.
		await rss.poll({ ref: "https://blog.example.com/feed.xml" }, undefined, signal, { sample: true });
		expect(requests[3]?.headers?.["if-none-match"]).toBeUndefined();
	});

	test("a feed with a DOCTYPE and an HTTP error are short codes", async () => {
		const bomb = fakeHttp(() => ({ body: `<!DOCTYPE rss [<!ENTITY a "aaaa">]><rss><channel><item><title>&a;</title></item></channel></rss>` }));
		expect(await codeOf(new RssConnector(bomb.http).poll({ ref: "https://bad.example.com/feed" }, undefined, signal))).toBe("bad_response");
		const gone = fakeHttp(() => ({ status: 500 }));
		expect(await codeOf(new RssConnector(gone.http).poll({ ref: "https://down.example.com/feed" }, undefined, signal))).toBe("http_status");
	});
});

describe("Hacker News", () => {
	const hits = {
		hits: [
			{ objectID: "101", title: "Code mode for MCP", url: "https://blog.example.com/code-mode", points: 180, num_comments: 40, created_at_i: 1_796_000_000 },
			{ objectID: "102", title: "Ask HN: connection pools?", url: null, story_text: "<p>How do you size them?</p>", points: 60, num_comments: 12, created_at_i: 1_796_000_600 },
		],
	};

	test("parses stories: points + comments as social score, the HN page when there is no link", async () => {
		const { http, requests } = fakeHttp(() => ({ body: JSON.stringify(hits) }));
		const now = 1_796_100_000_000;
		const res = await new HnConnector(http, () => now).poll({ ref: "connection pool" }, undefined, signal);
		expect(res.posts.map((p) => [p.id, p.url, p.socialScore])).toEqual([
			["101", "https://blog.example.com/code-mode", 220],
			["102", "https://news.ycombinator.com/item?id=102", 72],
		]);
		expect(res.cursor).toBe(new Date(1_796_000_600_000).toISOString());
		const url = new URL(requests[0]?.url ?? "");
		expect(url.origin + url.pathname).toBe("https://hn.algolia.com/api/v1/search_by_date");
		expect(url.searchParams.get("query")).toBe("connection pool");
		expect(url.searchParams.get("tags")).toBe("story");
		expect(url.searchParams.get("numericFilters")).toBe(`created_at_i>${now / 1000 - 86_400},points>=${HN_MIN_POINTS}`);
	});

	test("asks from a day before the cursor (stories gain points late); errors are codes", async () => {
		const { http, requests } = fakeHttp(() => ({ body: JSON.stringify({ hits: [] }) }));
		const res = await new HnConnector(http).poll({ ref: "rate limit" }, "2026-12-01T00:00:00.000Z", signal);
		expect(res).toEqual({ posts: [], cursor: "2026-12-01T00:00:00.000Z" });
		expect(new URL(requests[0]?.url ?? "").searchParams.get("numericFilters")).toBe(`created_at_i>${Date.UTC(2026, 10, 30) / 1000},points>=50`);
		expect(await codeOf(new HnConnector(fakeHttp(() => ({ status: 429 })).http).poll({ ref: "x" }, undefined, signal))).toBe("rate_limited");
		expect(await codeOf(new HnConnector(fakeHttp(() => ({ body: "<html>" })).http).poll({ ref: "x" }, undefined, signal))).toBe("bad_response");
	});
});

describe("GitHub releases", () => {
	const releases = [
		{ id: 9, tag_name: "v2.1.0", name: "Faster pools", body: "## Changes\n- pool resizing", html_url: "https://github.com/example/pool/releases/tag/v2.1.0", published_at: "2026-12-04T09:00:00Z", draft: false },
		{ id: 8, tag_name: "v2.0.0", name: "v2.0.0", body: "", html_url: "https://github.com/example/pool/releases/tag/v2.0.0", published_at: "2026-11-20T09:00:00Z", draft: false },
		{ id: 10, tag_name: "v3.0.0-draft", name: "", body: "wip", html_url: "", published_at: null, draft: true },
	];

	test("parses releases, drafts left out; title is repo and tag", async () => {
		const { http, requests } = fakeHttp(() => ({ body: JSON.stringify(releases), headers: { "x-ratelimit-remaining": "55", "x-ratelimit-reset": "1796000000" } }));
		const res = await new GitHubReleasesConnector(http).poll({ ref: "example/pool" }, undefined, signal);
		expect(res.posts.map((p) => p.title)).toEqual(["example/pool v2.1.0 – Faster pools", "example/pool v2.0.0"]);
		expect(res.posts[1]?.text).toBe("example/pool v2.0.0");
		expect(res.cursor).toBe("2026-12-04T09:00:00.000Z");
		expect(requests[0]?.url).toBe("https://api.github.com/repos/example/pool/releases?per_page=10");
		expect(requests[0]?.headers?.authorization).toBeUndefined();
	});

	test("nothing left of the hour: no request until the reset", async () => {
		let now = Date.UTC(2026, 11, 5, 10);
		const reset = Math.floor(now / 1000) + 1200;
		const { http, requests } = fakeHttp(() => ({ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } }));
		const gh = new GitHubReleasesConnector(http, () => now);
		expect(await codeOf(gh.poll({ ref: "example/pool" }, undefined, signal))).toBe("rate_limited");
		expect(gh.limitedUntil()).toBe(reset * 1000);
		expect(await codeOf(gh.poll({ ref: "example/other" }, undefined, signal))).toBe("rate_limited");
		expect(requests).toHaveLength(1);
		now = reset * 1000 + 1;
		expect(gh.limitedUntil()).toBe(0);
		expect(await codeOf(gh.poll({ ref: "example/other" }, undefined, signal))).toBe("rate_limited");
		expect(requests).toHaveLength(2);
		expect(await codeOf(new GitHubReleasesConnector(fakeHttp(() => ({ status: 404 })).http).poll({ ref: "example/gone" }, undefined, signal))).toBe("not_found");
		// "." and ".." are no repository: nothing is asked.
		const dots = fakeHttp(() => ({ body: "[]" }));
		expect(await codeOf(new GitHubReleasesConnector(dots.http).poll({ ref: "example/.." }, undefined, signal))).toBe("bad_ref");
		expect(dots.requests).toEqual([]);
	});
});

const BSKY_FEED = {
	feed: [
		{
			post: {
				uri: "at://did:plc:aaa/app.bsky.feed.post/1",
				author: { handle: "writer.example.com" },
				record: { text: "We moved our queue to Postgres, here is how", createdAt: "2026-12-04T10:00:00Z" },
				embed: { $type: "app.bsky.embed.external#view", external: { uri: "https://eng.example.com/queue?utm_source=bsky", title: "Postgres as a queue" } },
				likeCount: 30,
				repostCount: 5,
				indexedAt: "2026-12-04T10:00:01Z",
			},
		},
		{
			post: {
				uri: "at://did:plc:bbb/app.bsky.feed.post/2",
				author: { handle: "other.example.net" },
				record: {
					text: "Read this on rate limits",
					createdAt: "2026-12-04T11:00:00Z",
					facets: [{ features: [{ $type: "app.bsky.richtext.facet#link", uri: "https://limits.example.org/post" }] }],
				},
				likeCount: 3,
				repostCount: 1,
				indexedAt: "2026-12-04T11:00:01Z",
			},
			reason: { $type: "app.bsky.feed.defs#reasonRepost", indexedAt: "2026-12-04T12:00:00Z" },
		},
		{ post: { uri: "at://did:plc:aaa/app.bsky.feed.post/3", author: { handle: "writer.example.com" }, record: { text: "just thinking out loud" }, likeCount: 1, repostCount: 0, indexedAt: "2026-12-04T09:00:00Z" } },
	],
};

/** Credentials of a test: none, or fake values set at `setAt`. */
function creds(setAt: number, password = "fake-app-pass-0001"): CredentialSource & { reads: number } {
	const c = {
		reads: 0,
		setAt: () => setAt,
		get: async () => {
			c.reads++;
			return setAt === 0 ? undefined : { identifier: "reader.example.com", password };
		},
	};
	return c as unknown as CredentialSource & { reads: number };
}

describe("Bluesky", () => {
	test("without an app password nothing is asked: no_credentials", async () => {
		const { http, requests } = fakeHttp(() => ({ status: 500 }));
		const bsky = new BlueskyConnector(http, creds(0));
		expect(bsky.missingCredentials()).toBe(true);
		expect(await codeOf(bsky.poll({ ref: "writer.example.com" }, undefined, signal))).toBe("no_credentials");
		expect(requests).toEqual([]);
	});

	test("signs in once, reads the author's feed: links from cards and facets, likes + reposts, repost authors", async () => {
		const { http, requests } = fakeHttp((req) => {
			if (req.url.endsWith("createSession")) return { body: JSON.stringify({ accessJwt: "access-1", refreshJwt: "refresh-1" }) };
			if (req.url.includes("getAuthorFeed")) return { body: JSON.stringify(BSKY_FEED) };
			return undefined;
		});
		const bsky = new BlueskyConnector(http, creds(1000));
		const res = await bsky.poll({ ref: "writer.example.com" }, undefined, signal);
		expect(res.posts.map((p) => [p.url, p.socialScore, p.original])).toEqual([
			["https://eng.example.com/queue", 35, true],
			["https://limits.example.org/post", 4, false],
			[undefined, 1, true],
		]);
		expect(res.posts[0]?.title).toBe("Postgres as a queue");
		expect(res.posts[1]?.author).toEqual({ kind: "bluesky_actor", ref: "other.example.net" });
		expect(res.cursor).toBe("2026-12-04T12:00:00.000Z");
		await bsky.poll({ ref: "writer.example.com" }, res.cursor, signal);
		expect(requests.filter((r) => r.url.endsWith("createSession"))).toHaveLength(1);
		expect(requests.at(-1)?.headers?.authorization).toBe("Bearer access-1");
	});

	test("an expired token is refreshed; a refused sign-in is not tried again for an hour", async () => {
		let expired = true;
		const { http, requests } = fakeHttp((req) => {
			if (req.url.endsWith("createSession")) return { body: JSON.stringify({ accessJwt: "access-1", refreshJwt: "refresh-1" }) };
			if (req.url.endsWith("refreshSession")) {
				expired = false;
				return { body: JSON.stringify({ accessJwt: "access-2", refreshJwt: "refresh-2" }) };
			}
			if (expired) return { status: 400, body: JSON.stringify({ error: "ExpiredToken", message: "Token has expired" }) };
			return { body: JSON.stringify({ feed: [] }) };
		});
		await new BlueskyConnector(http, creds(1000)).poll({ ref: "writer.example.com" }, undefined, signal);
		expect(requests.map((r) => r.url.split("/xrpc/")[1]?.split("?")[0])).toEqual(["com.atproto.server.createSession", "app.bsky.feed.getAuthorFeed", "com.atproto.server.refreshSession", "app.bsky.feed.getAuthorFeed"]);
		expect(requests.at(-1)?.headers?.authorization).toBe("Bearer access-2");

		const refused = fakeHttp(() => ({ status: 401, body: JSON.stringify({ error: "AuthenticationRequired" }) }));
		let now = 5000;
		const bad = new BlueskyConnector(refused.http, creds(1000), () => now);
		expect(await codeOf(bad.poll({ ref: "writer.example.com" }, undefined, signal))).toBe("auth_failed");
		expect(await codeOf(bad.poll({ ref: "writer.example.com" }, undefined, signal))).toBe("auth_failed");
		expect(refused.requests).toHaveLength(1);
		now += 60 * 60_000 + 1;
		await codeOf(bad.poll({ ref: "writer.example.com" }, undefined, signal));
		expect(refused.requests).toHaveLength(2);
	});

	test("polls at once share one sign-in", async () => {
		const { http, requests } = fakeHttp((req) => (req.url.endsWith("createSession") ? { body: JSON.stringify({ accessJwt: "a", refreshJwt: "r" }) } : { body: JSON.stringify({ feed: [] }) }));
		const bsky = new BlueskyConnector(http, creds(1000));
		await Promise.all([bsky.poll({ ref: "one.example.com" }, undefined, signal), bsky.poll({ ref: "two.example.com" }, undefined, signal), bsky.poll({ ref: "three.example.com" }, undefined, signal)]);
		expect(requests.filter((r) => r.url.endsWith("createSession"))).toHaveLength(1);
		expect(requests.filter((r) => r.url.includes("getAuthorFeed"))).toHaveLength(3);
	});

	test("429: nothing is asked until Bluesky's reset", async () => {
		const now = Date.UTC(2026, 11, 5);
		const { http, requests } = fakeHttp((req) =>
			req.url.endsWith("createSession") ? { body: JSON.stringify({ accessJwt: "a", refreshJwt: "r" }) } : { status: 429, headers: { "ratelimit-reset": String(now / 1000 + 300) } },
		);
		const bsky = new BlueskyConnector(http, creds(1000), () => now);
		expect(await codeOf(bsky.poll({ ref: "writer.example.com" }, undefined, signal))).toBe("rate_limited");
		expect(bsky.limitedUntil()).toBe(now + 300_000);
		expect(await codeOf(bsky.poll({ ref: "writer.example.com" }, undefined, signal))).toBe("rate_limited");
		expect(requests).toHaveLength(2);
	});
});

function redditEntry(i: number, shared: string | undefined): string {
	const link = shared ?? `https://www.reddit.com/r/example/comments/abc${i}/post_${i}/`;
	return `<entry><author><name>/u/someone</name></author><content type="html">&lt;div&gt;&lt;p&gt;Body ${i} about caching&lt;/p&gt;&lt;/div&gt; submitted by &lt;a href="https://www.reddit.com/user/someone"&gt; /u/someone &lt;/a&gt; &lt;br/&gt; &lt;span&gt;&lt;a href="${link}"&gt;[link]&lt;/a&gt;&lt;/span&gt; &lt;span&gt;&lt;a href="https://www.reddit.com/r/example/comments/abc${i}/post_${i}/"&gt;[comments]&lt;/a&gt;&lt;/span&gt;</content><id>t3_abc${i}</id><link href="https://www.reddit.com/r/example/comments/abc${i}/post_${i}/"/><updated>2026-12-0${(i % 9) + 1}T10:00:00+00:00</updated><published>2026-12-0${(i % 9) + 1}T10:00:00+00:00</published><title>Post ${i}</title></entry>`;
}

describe("Reddit (public feed)", () => {
	test("reads the day's top feed: the shared link when it leaves Reddit, else the permalink; 10 posts at most; social score 0", async () => {
		const entries = Array.from({ length: 12 }, (_, i) => redditEntry(i, i === 0 ? "https://eng.example.com/cache-stampede" : undefined)).join("");
		const { http, requests } = fakeHttp(() => ({ body: `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>top</title>${entries}</feed>`, contentType: "application/atom+xml" }));
		const res = await new RedditConnector(http, () => Date.UTC(2026, 11, 10)).poll({ ref: "example" }, undefined, signal);
		expect(res.posts).toHaveLength(REDDIT_MAX_POSTS);
		expect(res.posts[0]).toMatchObject({ id: "t3_abc0", url: "https://eng.example.com/cache-stampede", title: "Post 0", socialScore: 0, links: ["https://www.reddit.com/r/example/comments/abc0/post_0"] });
		expect(res.posts[0]?.text).toContain("Body 0 about caching");
		expect(res.posts[0]?.text).not.toContain("[link]");
		expect(res.posts[1]?.url).toBe("https://www.reddit.com/r/example/comments/abc1/post_1");
		expect(requests[0]?.url).toBe("https://www.reddit.com/r/example/top/.rss?t=day");
		expect(requests[0]?.headers?.authorization).toBeUndefined();
		expect(res.cursor).toBe("2026-12-09T10:00:00.000Z");
	});

	test("429: Reddit is left alone until Retry-After", async () => {
		const now = Date.UTC(2026, 11, 5);
		const { http, requests } = fakeHttp(() => ({ status: 429, headers: { "retry-after": "120" } }));
		const reddit = new RedditConnector(http, () => now);
		expect(await codeOf(reddit.poll({ ref: "example" }, undefined, signal))).toBe("rate_limited");
		expect(reddit.limitedUntil()).toBe(now + 120_000);
		expect(await codeOf(reddit.poll({ ref: "other" }, undefined, signal))).toBe("rate_limited");
		expect(requests).toHaveLength(1);
	});
});
