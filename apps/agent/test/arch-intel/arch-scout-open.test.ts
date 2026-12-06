// The source scout beyond Telegram: a site whose articles were kept 3 times in
// two weeks is proposed by the feed its home page announces; a GitHub
// repository kept items linked into 3 times is proposed by its releases; each
// is sampled through its connector and scored like a channel; anything Chat
// already lists is left out without a request; Bluesky accounts only with the
// owner's app password.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { ArchJevBudget } from "../../src/arch-intel/arch-score.ts";
import { feedLinkOf } from "../../src/arch-intel/arch-scout-open.ts";
import { ArchMentions, ArchScout } from "../../src/arch-intel/arch-scout.ts";
import { ArchSeenRefs } from "../../src/arch-intel/arch-seen-refs.ts";
import { ArchCredentialStore } from "../../src/arch-intel/connectors/arch-credentials.ts";
import { createConnectors } from "../../src/arch-intel/connectors/connector-set.ts";
import { FakeArchServer, fakeJev, PATTERN } from "./arch-fakes.ts";
import { fakeHttp } from "./connector-fakes.ts";

const DAY = 24 * 60 * 60_000;
const body = (topic: string) => `${topic}: how we built it with pgx. ${"Details on the design and the trade-offs. ".repeat(5)}`;

function feed(): string {
	const items = Array.from({ length: 8 }, (_, i) => `<item><title>Post ${i}</title><link>https://blog.example.com/p${i}</link><guid>p${i}</guid><pubDate>${new Date(Date.UTC(2026, 10, 20 + i)).toUTCString()}</pubDate><description>${body(`Topic ${i}`)}</description></item>`);
	return `<rss version="2.0"><channel><title>Blog</title>${items.join("")}</channel></rss>`;
}

function releases(): string {
	return JSON.stringify(Array.from({ length: 6 }, (_, i) => ({ id: i + 1, tag_name: `v1.${i}.0`, name: "", body: body(`Release ${i}`), html_url: `https://github.com/example/pool/releases/tag/v1.${i}.0`, published_at: new Date(Date.UTC(2026, 10, 1 + i)).toISOString() })));
}

function setup(opts: { noKey?: boolean } = {}) {
	let now = Date.UTC(2026, 11, 5);
	const dir = mkdtempSync(join(tmpdir(), "arch-scout-open-"));
	const server = new FakeArchServer();
	const { http, requests } = fakeHttp((req) => {
		if (req.url === "https://blog.example.com/") return { contentType: "text/html", body: `<html><head><title>Example Blog</title><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head><body></body></html>` };
		if (req.url === "https://blog.example.com/feed.xml") return { body: feed(), contentType: "application/rss+xml" };
		if (req.url.startsWith("https://api.github.com/repos/example/pool/releases")) return { body: releases() };
		return undefined;
	});
	const seenRefs = new ArchSeenRefs(dir, () => now);
	const connectors = createConnectors(http, new ArchCredentialStore(dir), () => now);
	const jev = fakeJev(() => ({ probs: PATTERN }));
	const scout = new ArchScout({
		dataDir: dir,
		remote: server,
		enabled: () => true,
		account: () => "https://auth.example alice",
		keySet: () => true,
		key: async () => (opts.noKey === true ? undefined : "key"),
		isSensitive: () => false,
		interests: () => ["pgx"],
		budget: new ArchJevBudget(() => now, 1000),
		mentions: new ArchMentions(),
		open: { seenRefs, connectors, http },
		log: () => undefined,
		jev: { fetch: jev.fetch },
		now: () => now,
		sleep: async (ms) => {
			now += ms;
		},
		checkMs: 0,
	});
	const keep = (n: number, primaryUrl: string, links: string[] = []) => {
		for (let i = 0; i < n; i++) seenRefs.noteKept({ itemKey: `${primaryUrl}#${i}`.padEnd(16, "x"), primaryUrl: `${primaryUrl}/${i}`, links });
	};
	return { server, scout, requests, seenRefs, keep, dir, later: (ms: number) => (now += ms) };
}

describe("feedLinkOf", () => {
	test("finds an RSS or Atom alternate link, resolved against the page", () => {
		expect(feedLinkOf(`<link rel="stylesheet" href="/a.css"><link type="application/atom+xml" rel="alternate" href="https://x.example.com/atom">`, "https://x.example.com/")).toEqual({ url: "https://x.example.com/atom", title: "" });
		expect(feedLinkOf(`<link rel="alternate" type="text/html" href="/x">`, "https://x.example.com/")).toBeUndefined();
	});
});

describe("ArchScout on open networks", () => {
	test("proposes the feed of a host kept 3 times and a GitHub repository linked 3 times", async () => {
		const s = setup();
		s.keep(3, "https://blog.example.com/post");
		s.keep(3, "https://github.com/Example/Pool/pull");
		// Twice only: not yet a candidate.
		s.keep(2, "https://rare.example.org/b");
		const sent = await s.scout.run();
		expect(sent.map((c) => [c.kind, c.ref, c.title])).toEqual(
			expect.arrayContaining([
				["github_repo", "example/pool", "example/pool"],
				["rss", "https://blog.example.com/feed.xml", "Example Blog"],
			]),
		);
		expect(sent).toHaveLength(2);
		for (const c of sent) expect(c.score).toBeGreaterThanOrEqual(30);
		expect(s.server.added).toEqual([sent]);
		expect(s.requests.some((r) => r.url.includes("rare.example.org"))).toBe(false);
		// Tried refs count again from zero: tomorrow's run does not fetch them again.
		expect(s.seenRefs.frequent("rss_host")).not.toContain("blog.example.com");
	});

	test("a run that stops before judging a candidate keeps its count for the next run", async () => {
		const s = setup({ noKey: true });
		s.keep(3, "https://github.com/example/pool/issues");
		expect(await s.scout.run()).toEqual([]);
		expect(s.seenRefs.frequent("github_repo")).toEqual(["example/pool"]);
	});

	test("sources Chat already lists are left out without a request", async () => {
		const s = setup();
		s.server.known = [
			{ kind: "rss", ref: "https://blog.example.com/other-feed.xml" },
			{ kind: "github_repo", ref: "example/pool" },
		];
		s.keep(3, "https://blog.example.com/post");
		s.keep(3, "https://github.com/example/pool/issues");
		expect(await s.scout.run()).toEqual([]);
		expect(s.requests).toEqual([]);
	});

	test("Bluesky accounts are candidates only with the owner's app password; counts last two weeks", async () => {
		const s = setup();
		s.keep(3, "https://x.example.net/a", ["https://bsky.app/profile/writer.example.com"]);
		await s.scout.run();
		expect(s.requests.some((r) => r.url.includes("bsky.social"))).toBe(false);
		s.keep(3, "https://old.example.org/a");
		s.later(15 * DAY);
		expect(s.seenRefs.frequent("rss_host")).toEqual([]);
	});
});
