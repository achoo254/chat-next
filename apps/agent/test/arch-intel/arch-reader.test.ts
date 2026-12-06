// The Architecture reader against a fake Chat (its list and its chats), a fake
// article fetch and a fake Jev: only the chosen machine reads; the first look
// only notes the newest message; a chat hidden from AI waits; without a key
// nothing is read; a repost of the code mode article becomes one pattern item
// that links to the blog, not the repost; one article from two sources is
// fetched and weighed once and handed over for each source; a failing Jev is
// asked again three times, then the message is left; items go before the
// position moves.
import { describe, expect, test } from "vitest";
import { FetchRefused, type Article } from "../../src/arch-intel/arch-fetch.ts";
import { ArchReader, type ArchReaderDeps } from "../../src/arch-intel/arch-reader.ts";
import { ArchJevBudget } from "../../src/arch-intel/arch-score.ts";
import { ArchMentions } from "../../src/arch-intel/arch-scout.ts";
import { FakeArchServer, FakeChats, fakeJev, type JevPlan, NONE, PATTERN, telegramSource } from "./arch-fakes.ts";

const CHAT_A = 21;
const CHAT_B = 22;
const BLOG = "https://blog.example.com/code-mode";
const CODE_MODE_POST = `Code Mode: the better way to use MCP. Thay vì gọi tool trực tiếp, agent viết code TypeScript gọi API.\n${BLOG}/?utm_source=telegram\nvia https://t.me/somechannel/12`;
const SHORT = "https://ku.bz/mG7jhf-Q7";
/** Its first request fails in a way that may pass; the next one leads to the blog. */
const FLAKY = "https://bit.ly/flaky";
const ARTICLE: Article = { url: BLOG, title: "Code Mode: the better way to use MCP", text: "We found agents are better at writing code that calls an API than at calling tools directly. ".repeat(20) };

function setup(options: { key?: boolean; jev?: (ctx: string) => JevPlan; now?: () => number } = {}) {
	const server = new FakeArchServer();
	const chats = new FakeChats();
	const fetched: string[] = [];
	const jev = fakeJev((b) => (options.jev ? options.jev(b.context) : { probs: b.context.includes("Code Mode") ? PATTERN : NONE }));
	const logs: string[] = [];
	const mentions = new ArchMentions();
	const now = options.now ?? Date.now;
	const resolved: string[] = [];
	const deps: ArchReaderDeps = {
		remote: server,
		enabled: () => true,
		account: () => "https://auth.example alice",
		callChat: chats.call,
		keySet: () => options.key !== false,
		key: async () => "key",
		isSensitive: () => false,
		interests: (kw) => [...kw, "pgx", "react"],
		budget: new ArchJevBudget(now),
		fetchArticle: async (url) => {
			fetched.push(url);
			if (url.startsWith(BLOG)) return ARTICLE;
			throw new FetchRefused("blocked_address");
		},
		resolveLink: async (url) => {
			resolved.push(url);
			if (url === FLAKY) return resolved.filter((u) => u === FLAKY).length > 1 ? BLOG : undefined;
			return url === SHORT ? BLOG : null;
		},
		mentions,
		log: (l) => logs.push(l),
		jev: { fetch: jev.fetch },
		now,
		pollMs: 0,
	};
	const reader = new ArchReader(deps);
	return { server, chats, reader, fetched, jev, logs, mentions, deps, resolved };
}

describe("ArchReader", () => {
	test("a machine that is not the reader reads nothing", async () => {
		const s = setup();
		s.server.reader = false;
		s.server.sources = [telegramSource(1, CHAT_A, { cursor: "0" })];
		s.chats.put(CHAT_A, { seq: 1, text: CODE_MODE_POST });
		await s.reader.tick();
		expect(s.chats.calls).toEqual([]);
		expect(s.server.reports).toEqual([]);
		expect(s.jev.bodies).toEqual([]);
	});

	test("the first look only notes the newest message", async () => {
		const s = setup();
		s.server.sources = [telegramSource(1, CHAT_A)];
		s.chats.put(CHAT_A, { seq: 4, text: CODE_MODE_POST }, { seq: 9, text: CODE_MODE_POST });
		await s.reader.tick();
		expect(s.jev.bodies).toEqual([]);
		expect(s.server.reports.at(-1)).toEqual([{ id: 1, cursor: "9", seenAdd: 0, keptAdd: 0, readState: "ok" }]);
	});

	test("the code mode repost becomes one pattern item linking to the blog", async () => {
		const s = setup();
		s.server.sources = [telegramSource(1, CHAT_A, { cursor: "0" })];
		s.chats.put(CHAT_A, { seq: 1, text: CODE_MODE_POST }, { seq: 2, text: "Giveaway! Join now https://promo.example.net/win" });
		await s.reader.tick();
		const items = s.server.allItems();
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ kind: "pattern", primaryUrl: BLOG, sourceId: 1, socialScore: 0, score: 95, title: ARTICLE.title });
		expect(items[0]?.itemKey).toMatch(/^[0-9a-f]{32}$/);
		expect(items[0]?.summary.length).toBeLessThanOrEqual(401);
		expect(items[0]?.summary.startsWith("We found agents")).toBe(true);
		expect(s.fetched).toEqual([BLOG, "https://promo.example.net/win"]);
		// The article goes to Jev as data, with the interest names and nothing else of the owner's.
		const ctx = JSON.parse((JSON.parse(s.jev.bodies[0] ?? "{}") as { state: { context: string } }).state.context) as { article: { host: string }; interests: string[] };
		expect(ctx.article.host).toBe("blog.example.com");
		expect(ctx.interests).toEqual(["pgx", "react"]);
		expect(s.server.reports.at(-1)).toEqual([{ id: 1, cursor: "2", seenAdd: 2, keptAdd: 1, readState: "ok" }]);
		// The repost named a Telegram channel: the scout hears of it.
		expect(s.mentions.frequent(1).usernames).toEqual(["somechannel"]);
	});

	test("one article from two sources is fetched and weighed once, and handed over for each source", async () => {
		const s = setup();
		s.server.sources = [telegramSource(1, CHAT_A, { cursor: "0" }), telegramSource(2, CHAT_B, { cursor: "0" })];
		s.chats.put(CHAT_A, { seq: 1, text: CODE_MODE_POST });
		s.chats.put(CHAT_B, { seq: 1, text: `Must read ${BLOG}#intro` }, { seq: 2, text: `Again ${BLOG}?utm_campaign=x` });
		await s.reader.tick();
		expect(s.fetched).toEqual([BLOG]);
		expect(s.jev.bodies).toHaveLength(1);
		const items = s.server.allItems();
		expect(items.map((i) => i.sourceId)).toEqual([1, 2]);
		expect(new Set(items.map((i) => i.itemKey)).size).toBe(1);
		expect(s.server.reports.at(-1)).toEqual([
			{ id: 1, cursor: "1", seenAdd: 1, keptAdd: 1, readState: "ok" },
			{ id: 2, cursor: "2", seenAdd: 2, keptAdd: 1, readState: "ok" },
		]);
	});

	test("a short link is followed: the item is the article, one with the same article posted in full", async () => {
		const s = setup();
		s.server.sources = [telegramSource(1, CHAT_A, { cursor: "0" }), telegramSource(2, CHAT_B, { cursor: "0" })];
		s.chats.put(CHAT_A, { seq: 1, text: `Code Mode: the better way to use MCP https://kube.fm${SHORT}` }, { seq: 2, text: `Code Mode again ${SHORT}` });
		s.chats.put(CHAT_B, { seq: 1, text: CODE_MODE_POST });
		await s.reader.tick();
		expect(s.resolved).toEqual([SHORT]);
		expect(s.fetched).toEqual([BLOG]);
		const items = s.server.allItems();
		expect(new Set(items.map((i) => i.itemKey)).size).toBe(1);
		expect(items.every((i) => i.primaryUrl === BLOG)).toBe(true);
	});

	test("a short link that leads nowhere else stays the item's link", async () => {
		const s = setup();
		s.server.sources = [telegramSource(1, CHAT_A, { cursor: "0" })];
		s.chats.put(CHAT_A, { seq: 1, text: "Code Mode notes https://bit.ly/unknown" });
		await s.reader.tick();
		expect(s.resolved).toEqual(["https://bit.ly/unknown"]);
		expect(s.fetched).toEqual(["https://bit.ly/unknown"]);
	});

	test("a short link whose request may pass is asked again, not remembered as leading nowhere", async () => {
		const s = setup();
		s.server.sources = [telegramSource(1, CHAT_A, { cursor: "0" })];
		s.chats.put(CHAT_A, { seq: 1, text: `Code Mode ${FLAKY}` }, { seq: 2, text: `Code Mode again ${FLAKY}` });
		await s.reader.tick();
		expect(s.resolved).toEqual([FLAKY, FLAKY]);
		expect(s.server.allItems().map((i) => i.primaryUrl)).toContain(BLOG);
	});

	test("a title made of the short link's code is made from the article's link", async () => {
		const s = setup();
		s.server.sources = [telegramSource(1, CHAT_A, { cursor: "0" })];
		s.chats.put(CHAT_A, { seq: 1, text: SHORT });
		s.deps.fetchArticle = async () => {
			throw new FetchRefused("http_status");
		};
		s.deps.jev = { fetch: fakeJev(() => ({ probs: PATTERN })).fetch };
		await s.reader.tick();
		expect(s.server.allItems().map((i) => i.title)).toEqual(["Code mode"]);
	});

	test("a chat hidden from AI is not read and waits", async () => {
		const s = setup();
		s.server.sources = [telegramSource(1, CHAT_A, { cursor: "3", hiddenFromAi: true })];
		s.chats.put(CHAT_A, { seq: 4, text: CODE_MODE_POST });
		await s.reader.tick();
		expect(s.chats.calls).toEqual([]);
		expect(s.server.reports.at(-1)).toEqual([{ id: 1, cursor: "3", seenAdd: 0, keptAdd: 0, readState: "hidden" }]);

		// Chat refuses it even when the list did not say so yet.
		const t = setup();
		t.server.sources = [telegramSource(1, CHAT_A, { cursor: "3" })];
		t.chats.hidden.add(CHAT_A);
		t.chats.put(CHAT_A, { seq: 4, text: CODE_MODE_POST });
		await t.reader.tick();
		expect(t.jev.bodies).toEqual([]);
		expect(t.server.reports.at(-1)?.[0]?.readState).toBe("hidden");

		// Shown again: it starts from its newest message, nothing in between.
		t.chats.hidden.clear();
		t.chats.put(CHAT_A, { seq: 8, text: CODE_MODE_POST });
		await t.reader.tick();
		expect(t.jev.bodies).toEqual([]);
		expect(t.server.reports.at(-1)).toEqual([{ id: 1, cursor: "8", seenAdd: 0, keptAdd: 0, readState: "ok" }]);
	});

	test("without an Advisor key nothing is read", async () => {
		const s = setup({ key: false });
		s.server.sources = [telegramSource(1, CHAT_A, { cursor: "0" })];
		s.chats.put(CHAT_A, { seq: 1, text: CODE_MODE_POST });
		await s.reader.tick();
		expect(s.chats.calls).toEqual([]);
		expect(s.server.reports.at(-1)).toEqual([{ id: 1, cursor: "0", seenAdd: 0, keptAdd: 0, readState: "no_ai" }]);
	});

	test("a source not joined yet is left to Chat", async () => {
		const s = setup();
		s.server.sources = [telegramSource(1, undefined, { state: "trial", readState: "waiting_join" })];
		await s.reader.tick();
		expect(s.chats.calls).toEqual([]);
		expect(s.server.reports.at(-1)).toEqual([]);
	});

	test("Jev failing is asked again three times, then the message is left and the next one read", async () => {
		let failing = true;
		const s = setup({ jev: (ctx) => (failing && ctx.includes("first") ? { status: 503 } : { probs: PATTERN }) });
		s.server.sources = [telegramSource(1, CHAT_A, { cursor: "0" })];
		s.chats.put(CHAT_A, { seq: 1, text: "first post about connection pooling" }, { seq: 2, text: "second post about caching" });
		await s.reader.tick();
		expect(s.server.reports.at(-1)).toEqual([{ id: 1, cursor: "0", seenAdd: 0, keptAdd: 0, readState: "error", error: "jev_failed" }]);
		await s.reader.tick();
		expect(s.server.reports.at(-1)?.[0]?.cursor).toBe("0");
		await s.reader.tick();
		expect(s.jev.bodies.filter((b) => b.includes("first"))).toHaveLength(3);
		expect(s.server.reports.at(-1)).toEqual([{ id: 1, cursor: "2", seenAdd: 2, keptAdd: 1, readState: "ok" }]);
		expect(s.logs.some((l) => l.includes("left after 3 failed questions"))).toBe(true);
		failing = false;
	});

	test("Jev's minute budget stops the look; the rest waits", async () => {
		const s = setup();
		s.server.sources = [telegramSource(1, CHAT_A, { cursor: "0" })];
		for (let i = 1; i <= 8; i++) s.chats.put(CHAT_A, { seq: i, text: `post ${i} on rate limiting` });
		await s.reader.tick();
		expect(s.jev.bodies).toHaveLength(6);
		expect(s.server.reports.at(-1)?.[0]?.cursor).toBe("6");
	});

	test("items Chat does not take keep the position where it was", async () => {
		const s = setup();
		s.server.sources = [telegramSource(1, CHAT_A, { cursor: "0" })];
		s.chats.put(CHAT_A, { seq: 1, text: CODE_MODE_POST });
		s.server.failItems = true;
		await s.reader.tick();
		expect(s.server.reports.at(-1)).toEqual([{ id: 1, cursor: "0", seenAdd: 0, keptAdd: 0, readState: "error", error: "push_failed" }]);
		s.server.failItems = false;
		await s.reader.tick();
		expect(s.server.allItems()).toHaveLength(1);
		expect(s.server.reports.at(-1)?.[0]?.cursor).toBe("1");
	});

	test("a report Chat did not take is sent again as it was, with its operation id, before the next look", async () => {
		const s = setup();
		s.server.sources = [telegramSource(1, CHAT_A, { cursor: "0" })];
		s.chats.put(CHAT_A, { seq: 1, text: CODE_MODE_POST });
		s.server.failReports = true;
		await s.reader.tick();
		expect(s.server.reports).toEqual([]);
		// Still out of reach: nothing is read meanwhile.
		const reads = s.server.reads;
		await s.reader.tick();
		expect(s.server.reads).toBe(reads);
		s.server.failReports = false;
		await s.reader.tick();
		expect(s.server.reports[0]).toEqual([{ id: 1, cursor: "1", seenAdd: 1, keptAdd: 1, readState: "ok" }]);
		expect(s.server.reportOps[0]).toMatch(/^tunelo:arch-look-/);
		expect(new Set(s.server.reportOps.slice(0, 3)).size).toBe(1);
		expect(s.server.reports.at(-1)).toEqual([{ id: 1, cursor: "1", seenAdd: 0, keptAdd: 0, readState: "ok" }]);
		expect(s.jev.bodies).toHaveLength(1);
	});

	test("a report whose answer was lost counts once", async () => {
		const s = setup();
		s.server.sources = [telegramSource(1, CHAT_A, { cursor: "0" })];
		s.chats.put(CHAT_A, { seq: 1, text: CODE_MODE_POST }, { seq: 2, text: CODE_MODE_POST.replace("code-mode", "code-mode-2") });
		s.server.loseReportAnswers = true;
		await s.reader.tick();
		s.server.loseReportAnswers = false;
		await s.reader.tick();
		expect(s.server.reportOps[1]).toBe(s.server.reportOps[0]);
		expect(s.server.sources[0]?.seen).toBe(2);
		expect(s.server.reports).toHaveLength(2);
	});

	test("posts without an article link are kept; one of links only takes its first words as title", async () => {
		const s = setup({ jev: () => ({ probs: PATTERN }) });
		s.server.sources = [telegramSource(1, CHAT_A, { cursor: "0" })];
		const words = "Connection pool sizing: tại sao 10 kết nối nhanh hơn 100. ".repeat(10);
		s.chats.put(CHAT_A, { seq: 1, text: words }, { seq: 2, text: "https://t.me/somechannel/12" });
		await s.reader.tick();
		const items = s.server.allItems();
		expect(items.map((i) => i.primaryUrl)).toEqual(["", ""]);
		expect(items[0]?.title.startsWith("Connection pool sizing")).toBe(true);
		expect([...(items[0]?.title ?? "")].length).toBeLessThanOrEqual(200);
		// No line without links: the title is the post's first words.
		expect(items[1]?.title).toBe("https://t.me/somechannel/12");
		expect(s.server.reports.at(-1)?.[0]).toMatchObject({ cursor: "2", readState: "ok" });
	});

	test("a long article title is cut to what Chat keeps", async () => {
		const s = setup();
		s.server.sources = [telegramSource(1, CHAT_A, { cursor: "0" })];
		s.deps.fetchArticle = async () => ({ ...ARTICLE, title: `Code Mode ${"and more words ".repeat(40)}` });
		s.chats.put(CHAT_A, { seq: 1, text: CODE_MODE_POST });
		await s.reader.tick();
		const title = s.server.allItems()[0]?.title ?? "";
		expect([...title].length).toBeLessThanOrEqual(200);
		expect(title.endsWith("…")).toBe(true);
	});

	test("an item Chat refuses is left out and the source moves on", async () => {
		const s = setup({ jev: () => ({ probs: PATTERN }) });
		s.server.sources = [telegramSource(1, CHAT_A, { cursor: "0" })];
		s.chats.put(CHAT_A, { seq: 1, text: "First post about connection pools and their sizing." }, { seq: 2, text: "Second post about rate limits at the edge." });
		await s.reader.tick();
		const keys = s.server.allItems().map((i) => i.itemKey);
		expect(keys).toHaveLength(2);
		// Read again from the start, the server now refuses the first item: only the second is taken, and the position moves.
		const s2 = setup({ jev: () => ({ probs: PATTERN }) });
		s2.server.sources = [telegramSource(1, CHAT_A, { cursor: "0" })];
		s2.chats.put(CHAT_A, { seq: 1, text: "First post about connection pools and their sizing." }, { seq: 2, text: "Second post about rate limits at the edge." });
		s2.server.refuseKeys.add(keys[0] as string);
		await s2.reader.tick();
		expect(s2.server.allItems().map((i) => i.itemKey)).toEqual([keys[1]]);
		expect(s2.server.reports.at(-1)?.[0]).toMatchObject({ cursor: "2", readState: "ok" });
		expect(s2.logs.some((l) => l.includes("left out"))).toBe(true);
	});
});
