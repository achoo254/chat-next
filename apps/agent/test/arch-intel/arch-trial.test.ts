// The Advisor decides on Architecture sources by itself: confident follow
// approves, confident skip rejects, unsure asks again later and rejects the
// second time; at most 5 Telegram approvals a day; a source the owner decided
// on is never touched; a trial past 14 days that kept under 5% is dropped
// without asking, any other is put to Jev as keep or drop. What Jev reads is
// numbers and cut titles, never the channel's name or a full post.
import { describe, expect, test } from "vitest";
import type { ArchCandidate, ArchReading } from "../../src/arch-intel/arch-remote.ts";
import { ArchJevBudget } from "../../src/arch-intel/arch-score.ts";
import { ARCH_APPROVALS_PER_DAY, ArchDecisions } from "../../src/arch-intel/arch-trial.ts";
import { FakeArchServer, fakeJev, type JevPlan, telegramSource } from "./arch-fakes.ts";

const DAY = 24 * 60 * 60_000;
const NOW = Date.UTC(2026, 11, 5, 5);

const FOLLOW_SURE: JevPlan = { probs: [0.85, 0.15], confidence: 0.8 };
const SKIP_SURE: JevPlan = { probs: [0.1, 0.9], confidence: 0.8 };
const UNSURE: JevPlan = { probs: [0.55, 0.45], confidence: 0.4 };

function candidate(id: number, over: Partial<ArchCandidate> = {}): ArchCandidate {
	return { id, kind: "telegram", ref: `secretchannel${id}`, title: `Small Channel ${id}`, score: 54, sampleReason: "kept 14/20, original 16/20, match 9/20, ~12 posts/week", askCount: 0, ownerDecided: false, ...over };
}

function setup(plan: JevPlan) {
	const server = new FakeArchServer();
	const jev = fakeJev(() => plan);
	let now = NOW;
	const decisions = new ArchDecisions({
		remote: server,
		keySet: () => true,
		key: async () => "key",
		isSensitive: () => false,
		// A roomy budget: the cap of approvals is what is tested, not the minute's questions.
		budget: new ArchJevBudget(() => now, 100),
		log: () => undefined,
		jev: { fetch: jev.fetch },
		now: () => now,
	});
	const reading = (over: Partial<ArchReading>): ArchReading => ({ reader: true, keywords: [], sources: [], candidates: [], known: [], ...over });
	return { server, jev, decisions, reading, later: (ms: number) => (now += ms) };
}

describe("ArchDecisions: candidates", () => {
	test("confident follow approves, with p and a reason built from the numbers", async () => {
		const s = setup(FOLLOW_SURE);
		s.server.posts.set("secretchannel1", [{ date: 0, text: `Postgres connection pooling at scale, part 1 ${"long text ".repeat(50)}` }]);
		await s.decisions.run(s.reading({ candidates: [candidate(1)] }));
		expect(s.server.decisions).toEqual([{ id: 1, decision: "approve", p: 0.85, reason: "Advisor: follow (p 0.85, confident); kept 14/20, original 16/20, match 9/20, ~12 posts/week" }]);
		const sent = s.jev.bodies[0] ?? "";
		expect(sent).not.toContain("secretchannel1");
		expect(sent).not.toContain("Small Channel");
		// Titles are cut to 80 characters: the post itself does not go.
		expect(sent).not.toContain("long text ".repeat(8));
		expect(sent).toContain("Postgres connection pooling");
	});

	test("confident skip rejects", async () => {
		const s = setup(SKIP_SURE);
		await s.decisions.run(s.reading({ candidates: [candidate(1)] }));
		expect(s.server.decisions.map((d) => d.decision)).toEqual(["reject"]);
	});

	test("unsure asks again later, and rejects when it was asked before", async () => {
		const s = setup(UNSURE);
		await s.decisions.run(s.reading({ candidates: [candidate(1)] }));
		expect(s.server.decisions.map((d) => d.decision)).toEqual(["later"]);
		await s.decisions.run(s.reading({ candidates: [candidate(2, { askCount: 1 })] }));
		expect(s.server.decisions.map((d) => d.decision)).toEqual(["later", "reject"]);
	});

	test("at most 5 Telegram approvals a day; the rest wait for the next day", async () => {
		const s = setup(FOLLOW_SURE);
		const many = Array.from({ length: 7 }, (_, i) => candidate(i + 1));
		await s.decisions.run(s.reading({ candidates: many }));
		expect(s.server.decisions.filter((d) => d.decision === "approve")).toHaveLength(ARCH_APPROVALS_PER_DAY);
		expect(s.jev.bodies).toHaveLength(ARCH_APPROVALS_PER_DAY);
		s.later(DAY);
		await s.decisions.run(s.reading({ candidates: many.slice(5) }));
		expect(s.server.decisions.filter((d) => d.decision === "approve")).toHaveLength(7);
	});

	test("candidates of every kind are decided; only Telegram approvals count against the day's cap", async () => {
		const s = setup(FOLLOW_SURE);
		const telegram = Array.from({ length: ARCH_APPROVALS_PER_DAY }, (_, i) => candidate(i + 1));
		const open = [
			candidate(10, { kind: "rss", ref: "https://blog.example.com/feed.xml", title: "Example Blog" }),
			candidate(11, { kind: "github_repo", ref: "example/pool", title: "example/pool" }),
			candidate(12, { kind: "reddit_sub", ref: "example", title: "r/example" }),
		];
		await s.decisions.run(s.reading({ candidates: [...telegram, ...open] }));
		expect(s.server.decisions.filter((d) => d.decision === "approve").map((d) => d.id)).toEqual([1, 2, 3, 4, 5, 10, 11, 12]);
		const questions = s.jev.bodies.slice(-3).map((b) => (JSON.parse(b) as { questions: { q: { instructions: string } } }).questions.q.instructions);
		expect(questions[0]).toContain("an RSS or Atom feed");
		expect(questions[1]).toContain("a GitHub repository's releases");
		expect(questions[2]).toContain("a subreddit");
		for (const body of s.jev.bodies.slice(-3)) {
			expect(body).not.toContain("blog.example.com");
			expect(body).not.toContain("example/pool");
		}
	});

	test("a candidate the owner decided on is never asked about", async () => {
		const s = setup(FOLLOW_SURE);
		await s.decisions.run(s.reading({ candidates: [candidate(1, { ownerDecided: true })] }));
		expect(s.jev.bodies).toEqual([]);
		expect(s.server.decisions).toEqual([]);
	});

	test("Jev failing decides nothing; the candidate is asked again later", async () => {
		const s = setup({ status: 503 });
		await s.decisions.run(s.reading({ candidates: [candidate(1)] }));
		expect(s.server.decisions).toEqual([]);
		await s.decisions.run(s.reading({ candidates: [candidate(1)] }));
		expect(s.jev.bodies).toHaveLength(1);
	});
});

describe("ArchDecisions: trials", () => {
	const trial = (id: number, seen: number, kept: number, days: number, over = {}) => telegramSource(id, 30 + id, { state: "trial", trialSince: NOW - days * DAY, seen, kept, readState: "ok", ...over });

	test("a trial past 14 days that kept under 5% is dropped without asking", async () => {
		const s = setup(FOLLOW_SURE);
		await s.decisions.run(s.reading({ sources: [trial(1, 200, 4, 15), trial(2, 0, 0, 20)] }));
		expect(s.jev.bodies).toEqual([]);
		expect(s.server.decisions.map((d) => [d.id, d.decision, d.p])).toEqual([
			[1, "drop", 1],
			[2, "drop", 1],
		]);
		expect(s.server.decisions[0]?.reason).toBe("trial: kept 4/200 in 15 days, under 5%");
	});

	test("any other trial past 14 days is put to Jev: keep or drop", async () => {
		const keep = setup(FOLLOW_SURE);
		await keep.decisions.run(keep.reading({ sources: [trial(1, 100, 20, 14)] }));
		expect(keep.server.decisions.map((d) => d.decision)).toEqual(["keep"]);
		const context = (JSON.parse(keep.jev.bodies[0] ?? "{}") as { state: { context: string } }).state.context;
		expect(JSON.parse(context)).toEqual({ days: 14, seen: 100, kept: 20, kept_ratio: 0.2 });

		const drop = setup(SKIP_SURE);
		await drop.decisions.run(drop.reading({ sources: [trial(1, 100, 20, 14)] }));
		expect(drop.server.decisions.map((d) => d.decision)).toEqual(["drop"]);

		const unsure = setup(UNSURE);
		await unsure.decisions.run(unsure.reading({ sources: [trial(1, 100, 20, 14)] }));
		await unsure.decisions.run(unsure.reading({ sources: [trial(1, 100, 20, 14)] }));
		expect(unsure.server.decisions).toEqual([]);
		// Asked once a day at most.
		expect(unsure.jev.bodies).toHaveLength(1);
	});

	test("a trial that read nothing for want of a credential is not dropped; one that failed otherwise is", async () => {
		const s = setup(FOLLOW_SURE);
		await s.decisions.run(
			s.reading({
				sources: [
					trial(1, 0, 0, 20, { kind: "bluesky_actor", ref: "writer.example.com", readState: "error", error: "no_credentials" }),
					trial(2, 0, 0, 20, { kind: "rss", ref: "https://gone.example.com/feed", readState: "error", error: "not_found" }),
				],
			}),
		);
		expect(s.server.decisions.map((d) => [d.id, d.decision])).toEqual([[2, "drop"]]);
	});

	test("a young trial, one waiting to join, and one the owner decided on are left", async () => {
		const s = setup(SKIP_SURE);
		await s.decisions.run(s.reading({ sources: [trial(1, 100, 1, 10), trial(2, 0, 0, 20, { readState: "waiting_join" }), trial(3, 100, 1, 20, { ownerDecided: true })] }));
		expect(s.server.decisions).toEqual([]);
		expect(s.jev.bodies).toEqual([]);
	});
});
