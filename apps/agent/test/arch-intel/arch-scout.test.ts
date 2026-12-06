// The source scout finds Telegram channels from the owner's keywords, from
// channels similar to the active sources and from channels the sources keep
// naming; it leaves out sources Chat already has, samples each without
// joining, scores kept × original × profile match, and sends only the ones
// scoring 30 or more, with a numeric reason of its own.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { ArchJevBudget } from "../../src/arch-intel/arch-score.ts";
import { ARCH_SCOUT_EVERY_MS, ARCH_SCOUT_RETRY_MS, ARCH_SCOUT_MAX_SAMPLED, ARCH_SCOUT_MAX_TELEGRAM_CALLS, ArchMentions, ArchScout, channelScore, sampleReason } from "../../src/arch-intel/arch-scout.ts";
import { FakeArchServer, fakeJev, NONE, PATTERN, telegramSource } from "./arch-fakes.ts";

const own = (topic: string) => `${topic}: how we built it, what failed and what we measured. ${"Details on the design and the trade-offs we made. ".repeat(6)}`;
const ad = (i: number) => `Giveaway number ${i}! https://promo.example.net/${i}`;

function setup() {
	const server = new FakeArchServer();
	server.keywords = ["system design"];
	const jev = fakeJev((b) => ({ probs: b.context.includes("Giveaway") ? NONE : PATTERN }));
	let now = Date.UTC(2026, 11, 5);
	const sleeps: number[] = [];
	const mentions = new ArchMentions();
	const deps: ConstructorParameters<typeof ArchScout>[0] = {
		dataDir: mkdtempSync(join(tmpdir(), "arch-scout-")),
		remote: server,
		enabled: () => true,
		account: () => "https://auth.example alice",
		keySet: () => true,
		key: async () => "key",
		isSensitive: () => false,
		interests: (kw) => [...kw, "pgx"],
		budget: new ArchJevBudget(() => now),
		mentions,
		log: () => undefined,
		jev: { fetch: jev.fetch },
		now: () => now,
		// Waiting for the budget moves the clock instead.
		sleep: async (ms) => {
			sleeps.push(ms);
			now += ms;
		},
		checkMs: 0,
	};
	const scout = new ArchScout(deps);
	return { server, jev, scout, deps, mentions, sleeps, later: (ms: number) => (now += ms) };
}

describe("score and reason", () => {
	test("score = kept ratio × original ratio × (0.5 + 0.5 × match share), 0–100", () => {
		expect(channelScore(20, 20, 20, 20)).toBe(100);
		expect(channelScore(20, 10, 20, 0)).toBe(25);
		expect(channelScore(20, 16, 18, 10)).toBe(54);
		expect(channelScore(0, 0, 0, 0)).toBe(0);
		expect(sampleReason(20, 12, 15, 8, 9.4)).toBe("kept 12/20, original 15/20, match 8/20, ~9 posts/week");
	});
});

describe("ArchScout", () => {
	test("finds, samples and sends only channels scoring 30 or more", async () => {
		const s = setup();
		s.server.sources = [telegramSource(1, 21, { ref: "known_one", state: "active" })];
		s.server.search.set("system design", [
			{ username: "good_arch", title: "Good Arch", participants: 900 },
			{ username: "known_one", title: "Known", participants: 10 },
		]);
		s.server.similar.set("known_one", [{ username: "promo_feed", title: "Promo", participants: 50_000 }]);
		s.server.posts.set(
			"good_arch",
			Array.from({ length: 20 }, (_, i) => ({ date: Date.UTC(2026, 10, 1 + i), text: own(i % 2 === 0 ? "pgx pool tuning" : "Rate limiting") })),
		);
		s.server.posts.set(
			"promo_feed",
			Array.from({ length: 20 }, (_, i) => ({ date: 0, text: i < 4 ? own("Caching") : ad(i) })),
		);
		const sent = await s.scout.run();
		expect(sent).toEqual([{ kind: "telegram", ref: "good_arch", title: "Good Arch", score: 75, sampleReason: "kept 20/20, original 20/20, match 10/20, ~7 posts/week" }]);
		expect(s.server.added).toEqual([sent]);
		// A source Chat has is never sampled; the low-scoring one was sampled and left out.
		expect(s.server.samples.sort()).toEqual(["good_arch", "promo_feed"]);
		// 40 posts weighed at 4 a minute (2 of the 6 kept for the reader): the scout waited for its budget.
		expect(s.jev.bodies).toHaveLength(40);
		expect(s.sleeps.length).toBeGreaterThan(0);
	});

	test("channels the sources keep naming are candidates too", async () => {
		const s = setup();
		s.server.keywords = [];
		s.mentions.note(["named_twice"]);
		s.mentions.note(["named_twice", "named_once"]);
		s.server.posts.set("named_twice", Array.from({ length: 6 }, (_, i) => ({ date: 0, text: own(`Topic ${i}`) })));
		const sent = await s.scout.run();
		expect(sent.map((c) => c.ref)).toEqual(["named_twice"]);
		expect(s.server.samples).toEqual(["named_twice"]);
	});

	test("sources Chat lists in any state (rejected, dropped, put off) are never sampled again", async () => {
		const s = setup();
		s.server.known = [
			{ kind: "telegram", ref: "Rejected_One" },
			{ kind: "telegram", ref: "dropped_one" },
			{ kind: "rss", ref: "fresh_one" },
		];
		s.mentions.note(["rejected_one", "rejected_one"]);
		s.server.search.set("system design", [
			{ username: "dropped_one", title: "Dropped", participants: 10 },
			{ username: "fresh_one", title: "Fresh", participants: 10 },
		]);
		s.server.posts.set("fresh_one", Array.from({ length: 6 }, (_, i) => ({ date: 0, text: own(`Topic ${i}`) })));
		const sent = await s.scout.run();
		expect(s.server.samples).toEqual(["fresh_one"]);
		expect(sent.map((c) => c.ref)).toEqual(["fresh_one"]);
	});

	test("one run makes at most 25 Telegram calls and keeps its share for sampling", async () => {
		const s = setup();
		s.server.keywords = Array.from({ length: 10 }, (_, i) => `keyword ${i}`);
		s.server.sources = Array.from({ length: 10 }, (_, i) => telegramSource(i + 1, 100 + i, { ref: `active_${i}`, state: "active" }));
		for (let i = 0; i < 5; i++) {
			s.mentions.noteForward(`Forwarded ${i}`);
			s.mentions.noteForward(`Forwarded ${i}`);
		}
		// 5 forward searches and 10 similar lists find nothing; the keywords find one channel each, until the search's share is spent.
		for (let i = 0; i < 10; i++) s.server.search.set(`keyword ${i}`, [{ username: `found_${i}`, title: `Found ${i}`, participants: 5 }]);
		await s.scout.run();
		expect(s.server.telegramCalls).toBeLessThanOrEqual(ARCH_SCOUT_MAX_TELEGRAM_CALLS);
		expect(s.server.samples.length).toBeGreaterThan(0);
		expect(s.server.telegramCalls - s.server.samples.length).toBeLessThanOrEqual(ARCH_SCOUT_MAX_TELEGRAM_CALLS - ARCH_SCOUT_MAX_SAMPLED);
	});

	test("enough new channels found: the search stops and they are sampled", async () => {
		const s = setup();
		s.server.keywords = ["first", "second", "third"];
		s.server.search.set(
			"first",
			Array.from({ length: ARCH_SCOUT_MAX_SAMPLED }, (_, i) => ({ username: `new_channel_${i}`, title: `New ${i}`, participants: 5 })),
		);
		await s.scout.run();
		expect(s.server.searches).toEqual(["first"]);
		expect(s.server.samples).toHaveLength(ARCH_SCOUT_MAX_SAMPLED);
	});

	test("too few posts to judge: not proposed", async () => {
		const s = setup();
		s.server.search.set("system design", [{ username: "tiny_one", title: "Tiny", participants: 3 }]);
		s.server.posts.set("tiny_one", [{ date: 0, text: own("x") }]);
		expect(await s.scout.run()).toEqual([]);
		expect(s.jev.bodies).toEqual([]);
	});

	test("with nothing to search from, the day's run is kept for later", async () => {
		const s = setup();
		s.server.keywords = [];
		await s.scout.tick();
		expect(s.server.searches).toEqual([]);
		s.server.keywords = ["system design"];
		await s.scout.tick();
		expect(s.server.searches).toEqual(["system design"]);
	});

	test("a run whose samples mostly failed is tried again within the hour", async () => {
		const s = setup();
		s.server.search.set("system design", [
			{ username: "down_one", title: "Down one", participants: 10 },
			{ username: "down_two", title: "Down two", participants: 10 },
			{ username: "fine_one", title: "Fine one", participants: 10 },
		]);
		s.server.sampleFails.add("down_one");
		s.server.sampleFails.add("down_two");
		await s.scout.tick();
		expect(s.server.searches).toHaveLength(1);
		await s.scout.tick();
		expect(s.server.searches).toHaveLength(1);
		s.later(ARCH_SCOUT_RETRY_MS);
		s.server.sampleFails.clear();
		await s.scout.tick();
		expect(s.server.searches).toHaveLength(2);
		// A run whose samples went through waits a full day.
		await s.scout.tick();
		s.later(ARCH_SCOUT_RETRY_MS);
		await s.scout.tick();
		expect(s.server.searches).toHaveLength(2);
	});

	test("looks soon after it starts, not a whole check interval later", async () => {
		vi.useFakeTimers();
		try {
			const s = setup();
			const scout = new ArchScout({ ...s.deps, checkMs: 60 * 60_000 });
			scout.start();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(s.server.searches).toEqual([]);
			await vi.advanceTimersByTimeAsync(2 * 60_000);
			expect(s.server.searches).toEqual(["system design"]);
			scout.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	test("runs once a day, only on the reader", async () => {
		const s = setup();
		s.server.reader = false;
		expect(await s.scout.run()).toEqual([]);
		expect(s.server.searches).toEqual([]);
		s.server.reader = true;
		await s.scout.tick();
		expect(s.server.searches).toEqual(["system design"]);
		await s.scout.tick();
		expect(s.server.searches).toHaveLength(1);
		s.later(ARCH_SCOUT_EVERY_MS);
		await s.scout.tick();
		expect(s.server.searches).toHaveLength(2);
	});
});
