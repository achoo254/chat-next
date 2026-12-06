// The Architecture reader on open-network sources: the first poll only notes
// where a source is; new posts pass the cheap filter (interest names, or the
// kind's social threshold) before Jev; kept items carry the post's social
// score; each source is polled at most every 15 or 30 minutes; a Bluesky source
// without the owner's app password says no_credentials and asks nothing; the
// app password never reaches a log or a call to Chat; a feed whose host
// resolves to a private address is refused by the SSRF guard.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { ARCH_FEED_MAX_PER_POLL } from "../../src/arch-intel/arch-connector-poll.ts";
import { type ArchHttp, FetchRefused, guardedRequest, type Resolver } from "../../src/arch-intel/arch-fetch.ts";
import { ArchReader } from "../../src/arch-intel/arch-reader.ts";
import type { ArchSource } from "../../src/arch-intel/arch-remote.ts";
import { ArchJevBudget } from "../../src/arch-intel/arch-score.ts";
import { ArchCredentialStore } from "../../src/arch-intel/connectors/arch-credentials.ts";
import { createConnectors } from "../../src/arch-intel/connectors/connector-set.ts";
import { FakeArchServer, FakeChats, fakeJev, NONE, PATTERN, telegramSource } from "./arch-fakes.ts";
import { fakeHttp } from "./connector-fakes.ts";

const MIN = 60_000;
// A made-up value: the test checks it never leaves the sign-in request. secret-approved
const APP_PASSWORD = "zz-fake-app-password-0001"; // secret-approved

function source(id: number, kind: ArchSource["kind"], ref: string, cursor?: string): ArchSource {
	return telegramSource(id, undefined, { kind, ref, cursor });
}

function rssXml(entries: { id: string; title: string; at: number }[]): string {
	// An entry at 0 has no date.
	const items = entries.map((e) => `<item><title>${e.title}</title><link>https://blog.example.com/${e.id}</link><guid>${e.id}</guid>${e.at > 0 ? `<pubDate>${new Date(e.at).toUTCString()}</pubDate>` : ""}<description>${e.title} explained in depth.</description></item>`);
	return `<rss version="2.0"><channel><title>Blog</title>${items.join("")}</channel></rss>`;
}

function setup(route: Parameters<typeof fakeHttp>[0], opts: { http?: ArchHttp; dir?: string; perMinute?: number; chats?: FakeChats } = {}) {
	let now = Date.UTC(2026, 11, 5, 3);
	const server = new FakeArchServer();
	const fake = fakeHttp(route);
	const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "arch-conn-"));
	const credentials = new ArchCredentialStore(dir, () => now);
	const jev = fakeJev((b) => ({ probs: /Giveaway|unrelated/.test(b.context) ? NONE : PATTERN }));
	const logs: string[] = [];
	const reader = new ArchReader({
		remote: server,
		enabled: () => true,
		account: () => "https://auth.example alice",
		callChat: opts.chats?.call ?? (async () => ({ isError: true, content: [{ type: "text", text: "no chats here" }] })),
		keySet: () => true,
		key: async () => "key",
		isSensitive: () => false,
		interests: (kw) => [...kw, "pgx"],
		budget: new ArchJevBudget(() => now, opts.perMinute ?? 100),
		fetchArticle: async () => {
			throw new FetchRefused("http_status");
		},
		connectors: createConnectors(opts.http ?? fake.http, credentials, () => now),
		log: (l) => logs.push(l),
		jev: { fetch: jev.fetch },
		now: () => now,
		pollMs: 0,
	});
	return { server, reader, jev, logs, requests: fake.requests, credentials, later: (ms: number) => (now += ms), now: () => now };
}

describe("ArchReader on open networks", () => {
	test("RSS: the first poll notes the newest entry; then new entries go to Jev and kept ones to Chat", async () => {
		const base = Date.UTC(2026, 11, 4);
		let entries = [{ id: "old", title: "Old post on caching", at: base }];
		const s = setup(() => ({ body: rssXml(entries), contentType: "application/rss+xml" }));
		s.server.sources = [source(1, "rss", "https://blog.example.com/feed.xml")];
		await s.reader.tick();
		expect(s.jev.bodies).toEqual([]);
		expect(s.server.reports.at(-1)).toEqual([{ id: 1, cursor: new Date(base).toISOString(), seenAdd: 0, keptAdd: 0, readState: "ok" }]);

		entries = [...entries, { id: "new", title: "Connection pools with pgx", at: base + 3600_000 }, { id: "ad", title: "Giveaway of the week", at: base + 7200_000 }];
		// Within 30 minutes the feed is not asked again.
		s.later(10 * MIN);
		await s.reader.tick();
		expect(s.requests).toHaveLength(1);
		s.later(21 * MIN);
		await s.reader.tick();
		expect(s.requests).toHaveLength(2);
		expect(s.jev.bodies).toHaveLength(2);
		const items = s.server.allItems();
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ primaryUrl: "https://blog.example.com/new", title: "Connection pools with pgx", socialScore: 0, sourceId: 1 });
		expect(s.server.reports.at(-1)).toEqual([{ id: 1, cursor: new Date(base + 7200_000).toISOString(), seenAdd: 2, keptAdd: 1, readState: "ok" }]);
		expect(new Set(s.server.reportOps).size).toBe(s.server.reportOps.length);
	});

	test(`RSS: a feed that published a lot at once sends its newest ${ARCH_FEED_MAX_PER_POLL} to Jev`, async () => {
		const base = Date.UTC(2026, 11, 4);
		const entries = Array.from({ length: 15 }, (_, i) => ({ id: `p${i}`, title: `Design note ${i}`, at: base + (i + 1) * MIN }));
		const s = setup(() => ({ body: rssXml(entries) }));
		s.server.sources = [source(1, "rss", "https://blog.example.com/feed.xml", new Date(base).toISOString())];
		await s.reader.tick();
		expect(s.jev.bodies).toHaveLength(ARCH_FEED_MAX_PER_POLL);
		expect(s.server.allItems().map((i) => i.primaryUrl)).toContain("https://blog.example.com/p14");
		expect(s.server.allItems().map((i) => i.primaryUrl)).not.toContain("https://blog.example.com/p4");
		expect(s.server.reports.at(-1)?.[0]?.cursor).toBe(new Date(base + 15 * MIN).toISOString());
	});

	test("Hacker News: only stories with 100+ points and comments or naming an interest go to Jev; one that climbs later is weighed then", async () => {
		const at = Math.floor(Date.UTC(2026, 11, 5, 2) / 1000);
		let quiet = 60;
		const hits = () => ({
			hits: [
				{ objectID: "1", title: "How we scaled our API gateway", url: "https://eng.example.com/gw", points: 150, num_comments: 20, created_at_i: at },
				{ objectID: "2", title: "Tuning pgx connection pools", url: "https://pg.example.com/pools", points: 55, num_comments: 2, created_at_i: at + 60 },
				{ objectID: "3", title: "A quiet story on queues", url: "https://q.example.com/queues", points: quiet, num_comments: 5, created_at_i: at + 120 },
			],
		});
		const s = setup(() => ({ body: JSON.stringify(hits()) }));
		s.server.sources = [source(1, "hn_query", "architecture", new Date((at - 3600) * 1000).toISOString())];
		await s.reader.tick();
		expect(s.jev.bodies).toHaveLength(2);
		expect(s.server.allItems().map((i) => [i.primaryUrl, i.socialScore])).toEqual([
			["https://eng.example.com/gw", 170],
			["https://pg.example.com/pools", 57],
		]);
		expect(s.server.reports.at(-1)?.[0]).toMatchObject({ seenAdd: 3, keptAdd: 2, readState: "ok" });

		quiet = 140;
		s.later(15 * MIN);
		await s.reader.tick();
		expect(s.jev.bodies).toHaveLength(3);
		expect(s.server.allItems().at(-1)).toMatchObject({ primaryUrl: "https://q.example.com/queues", socialScore: 145 });
		// Counted as seen once, weighed once.
		expect(s.server.reports.at(-1)?.[0]).toMatchObject({ seenAdd: 0, keptAdd: 1 });
		s.later(15 * MIN);
		await s.reader.tick();
		expect(s.jev.bodies).toHaveLength(3);
	});

	test("Bluesky without an app password: no_credentials, nothing asked", async () => {
		const s = setup(() => ({ status: 500 }));
		s.server.sources = [source(1, "bluesky_actor", "writer.example.com", "2026-12-01T00:00:00.000Z")];
		await s.reader.tick();
		expect(s.requests).toEqual([]);
		expect(s.server.reports.at(-1)).toEqual([{ id: 1, seenAdd: 0, keptAdd: 0, readState: "error", error: "no_credentials", cursor: "2026-12-01T00:00:00.000Z" }]);
	});

	test("Bluesky: the app password goes to Bluesky's sign-in only, never to a log or a call to Chat", async () => {
		const feed = {
			feed: [
				{
					post: {
						uri: "at://did:plc:aaa/app.bsky.feed.post/9",
						author: { handle: "writer.example.com" },
						record: { text: "Our pgx pool sizing notes", createdAt: "2026-12-05T02:00:00Z" },
						embed: { external: { uri: "https://eng.example.com/pgx", title: "pgx pool sizing" } },
						likeCount: 2,
						repostCount: 0,
						indexedAt: "2026-12-05T02:00:00Z",
					},
				},
			],
		};
		const s = setup((req) => {
			if (req.url.endsWith("createSession")) return JSON.parse(req.body ?? "{}").password === APP_PASSWORD ? { body: JSON.stringify({ accessJwt: "acc", refreshJwt: "ref" }) } : { status: 401 };
			return { body: JSON.stringify(feed) };
		});
		await s.credentials.set("bluesky", { identifier: "reader.example.com", password: APP_PASSWORD });
		s.server.sources = [source(1, "bluesky_actor", "writer.example.com", "2026-12-01T00:00:00.000Z")];
		await s.reader.tick();
		expect(s.server.allItems()).toHaveLength(1);
		const withPassword = s.requests.filter((r) => JSON.stringify(r).includes(APP_PASSWORD));
		expect(withPassword.map((r) => r.url)).toEqual(["https://bsky.social/xrpc/com.atproto.server.createSession"]);
		const toChat = JSON.stringify([s.server.reports, s.server.items, s.server.added, s.server.decisions]);
		expect(toChat).not.toContain(APP_PASSWORD);
		expect(s.logs.join("\n")).not.toContain(APP_PASSWORD);
		expect(s.jev.bodies.join("\n")).not.toContain(APP_PASSWORD);
	});

	test("a feed whose host resolves to a private address is refused by the SSRF guard, before connecting", async () => {
		const resolve: Resolver = async () => [{ address: "10.0.0.5", family: 4 }];
		const http: ArchHttp = (req, o) => guardedRequest(req, { ...o, resolve });
		const s = setup(() => ({ body: "" }), { http });
		s.server.sources = [source(1, "rss", "https://feed.example.com/rss.xml", "2026-12-01T00:00:00.000Z")];
		await s.reader.tick();
		expect(s.server.reports.at(-1)).toEqual([{ id: 1, cursor: "2026-12-01T00:00:00.000Z", seenAdd: 0, keptAdd: 0, readState: "error", error: "blocked_address" }]);
	});
});

describe("ArchReader on open networks: positions", () => {
	const base = Date.UTC(2026, 11, 4);

	test("a look stopped midway keeps the feed's ETag unused: the next look asks in full and reads the rest", async () => {
		const entries = [1, 2, 3].map((i) => ({ id: `e${i}`, title: `Design note ${i}`, at: base + i * MIN }));
		const s = setup((req) => (req.headers?.["if-none-match"] === '"v1"' ? { status: 304 } : { body: rssXml(entries), headers: { etag: '"v1"' } }), { perMinute: 4 });
		s.server.sources = [source(1, "rss", "https://blog.example.com/feed.xml", new Date(base).toISOString())];
		// 4 questions a minute, 3 of them left to Telegram: one entry a minute.
		await s.reader.tick();
		expect(s.jev.bodies).toHaveLength(1);
		s.later(MIN + 1);
		await s.reader.tick();
		s.later(MIN + 1);
		await s.reader.tick();
		expect(s.server.allItems().map((i) => i.primaryUrl)).toEqual(["https://blog.example.com/e1", "https://blog.example.com/e2", "https://blog.example.com/e3"]);
		expect(s.requests.slice(0, 3).map((r) => r.headers?.["if-none-match"])).toEqual([undefined, undefined, undefined]);
		// All read: the next poll asks with the ETag.
		s.later(31 * MIN);
		await s.reader.tick();
		expect(s.requests[3]?.headers?.["if-none-match"]).toBe('"v1"');
		expect(s.jev.bodies).toHaveLength(3);
	});

	test("two posts of the same second across two polls are both read", async () => {
		const at = base + 5 * MIN;
		let entries = [{ id: "a", title: "First post", at }];
		const s = setup(() => ({ body: rssXml(entries) }));
		s.server.sources = [source(1, "rss", "https://blog.example.com/feed.xml", new Date(base).toISOString())];
		await s.reader.tick();
		entries = [...entries, { id: "b", title: "Second post", at }];
		s.later(31 * MIN);
		await s.reader.tick();
		expect(s.server.allItems().map((i) => i.primaryUrl)).toEqual(["https://blog.example.com/a", "https://blog.example.com/b"]);
		expect(s.jev.bodies).toHaveLength(2);
	});

	test("a feed without dates: new entries are read by their id", async () => {
		let entries = [{ id: "old", title: "Old undated post", at: 0 }];
		const s = setup(() => ({ body: rssXml(entries) }));
		s.server.sources = [source(1, "rss", "https://blog.example.com/feed.xml")];
		await s.reader.tick();
		expect(s.server.reports.at(-1)?.[0]?.cursor).toBe("1970-01-01T00:00:00.000Z");
		s.server.sources[0] = { ...(s.server.sources[0] as ArchSource), cursor: "1970-01-01T00:00:00.000Z" };
		entries = [{ id: "new", title: "New undated post", at: 0 }, ...entries];
		s.later(31 * MIN);
		await s.reader.tick();
		expect(s.server.allItems().map((i) => i.primaryUrl)).toEqual(["https://blog.example.com/new"]);
		expect(s.jev.bodies).toHaveLength(1);
	});

	test("a post dated in the future moves the cursor no further than an hour ahead", async () => {
		const s = setup(() => ({ body: rssXml([{ id: "f", title: "From the future", at: Date.UTC(2027, 0, 1) }]) }));
		s.server.sources = [source(1, "rss", "https://blog.example.com/feed.xml", new Date(base).toISOString())];
		await s.reader.tick();
		expect(s.server.reports.at(-1)?.[0]?.cursor).toBe(new Date(s.now() + 60 * MIN).toISOString());
	});

	test("Telegram is read first, and the open networks leave it 3 of the minute's 6 questions", async () => {
		const chats = new FakeChats();
		chats.put(21, { seq: 1, text: "Telegram post on pgx pools, explained in depth for operators" });
		const entries = Array.from({ length: 10 }, (_, i) => ({ id: `e${i}`, title: `Design note ${i}`, at: base + (i + 1) * MIN }));
		const s = setup(() => ({ body: rssXml(entries) }), { perMinute: 6, chats });
		s.server.sources = [source(2, "rss", "https://blog.example.com/feed.xml", new Date(base).toISOString()), telegramSource(1, 21, { cursor: "0" })];
		await s.reader.tick();
		expect(s.jev.bodies).toHaveLength(3);
		expect(s.jev.bodies[0]).toContain("Telegram post");
		expect(s.server.allItems().filter((i) => i.sourceId === 2)).toHaveLength(2);
	});

	test("what was handled survives a restart (kept on disk)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "arch-conn-"));
		const at = base + 5 * MIN;
		const route = () => ({ body: rssXml([{ id: "a", title: "First post", at }]) });
		const first = setupWithData(route, dir);
		first.server.sources = [source(1, "rss", "https://blog.example.com/feed.xml", new Date(base).toISOString())];
		await first.reader.tick();
		expect(first.jev.bodies).toHaveLength(1);
		const second = setupWithData(route, dir);
		// The cursor sits on that post's own second: only its id tells it was read.
		second.server.sources = [source(1, "rss", "https://blog.example.com/feed.xml", new Date(at).toISOString())];
		await second.reader.tick();
		expect(second.jev.bodies).toEqual([]);
	});
});

function setupWithData(route: Parameters<typeof fakeHttp>[0], dataDir: string) {
	const now = Date.UTC(2026, 11, 5, 3);
	const server = new FakeArchServer();
	const fake = fakeHttp(route);
	const jev = fakeJev(() => ({ probs: PATTERN }));
	const reader = new ArchReader({
		remote: server,
		enabled: () => true,
		account: () => "https://auth.example alice",
		callChat: async () => ({ isError: true, content: [] }),
		keySet: () => true,
		key: async () => "key",
		isSensitive: () => false,
		interests: () => [],
		budget: new ArchJevBudget(() => now, 100),
		fetchArticle: async () => {
			throw new FetchRefused("http_status");
		},
		connectors: createConnectors(fake.http, new ArchCredentialStore(dataDir, () => now), () => now),
		dataDir,
		log: () => undefined,
		jev: { fetch: jev.fetch },
		now: () => now,
		pollMs: 0,
	});
	return { server, reader, jev };
}
