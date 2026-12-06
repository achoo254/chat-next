// What the Architecture reader makes of a message's words: canonical links
// (tracking out, host lower case, no fragment or trailing slash), the primary
// article off Telegram's hosts, channels named, original posts against bare
// links, and one key for the same article however it was linked.
import { describe, expect, test } from "vitest";
import { TITLE_MAX, titleOf, UNTITLED } from "../../src/arch-intel/arch-items.ts";
import { canonicalUrl, firstLine, isOriginal, isShortLink, itemKeyOf, linksOf, mentionsOf, postTitleOf, primaryLinkOf, readArchText, withLinksAsOrigins } from "../../src/arch-intel/arch-text.ts";

describe("canonicalUrl", () => {
	test("drops tracking parameters, the fragment and the trailing slash, and lower-cases the host", () => {
		expect(canonicalUrl("https://Blog.Example.COM/posts/code-mode/?utm_source=tg&utm_medium=x&fbclid=1&gclid=2&ref=feed#top")).toBe("https://blog.example.com/posts/code-mode");
		expect(canonicalUrl("https://example.com/")).toBe("https://example.com");
		expect(canonicalUrl("https://example.com/a?b=2&a=1&utm_campaign=z")).toBe("https://example.com/a?a=1&b=2");
		expect(canonicalUrl("https://user:pw@example.com:443/x")).toBe("https://example.com/x");
	});

	test("refuses what is not an http(s) link", () => {
		expect(canonicalUrl("javascript:alert(1)")).toBeUndefined();
		expect(canonicalUrl("ftp://example.com/file")).toBeUndefined();
		expect(canonicalUrl("not a link")).toBeUndefined();
	});

	test("the same article linked two ways has one key", () => {
		const a = canonicalUrl("https://blog.example.com/code-mode?utm_source=a");
		const b = canonicalUrl("https://BLOG.example.com/code-mode/#intro");
		expect(a).toBe(b);
		expect(itemKeyOf(a, "one text")).toBe(itemKeyOf(b, "another text"));
		expect(itemKeyOf(a, "x")).toMatch(/^[0-9a-f]{32}$/);
	});

	test("without a link, the key comes from the normalised text", () => {
		expect(itemKeyOf(undefined, "Connection pooling, explained!")).toBe(itemKeyOf(undefined, "connection   POOLING explained"));
		expect(itemKeyOf(undefined, "rate limiting")).not.toBe(itemKeyOf(undefined, "caching"));
	});
});

describe("links and the primary article", () => {
	test("a Telegram link is never the primary article", () => {
		const links = linksOf("Đọc tại https://t.me/somechannel/123 và bài gốc https://blog.example.com/code-mode?utm_source=tg.");
		expect(links).toEqual(["https://t.me/somechannel/123", "https://blog.example.com/code-mode"]);
		expect(primaryLinkOf(links)).toBe("https://blog.example.com/code-mode");
		expect(primaryLinkOf(linksOf("only https://t.me/x/1"))).toBeUndefined();
	});

	test("two links written with no space between them are two links", () => {
		const links = linksOf("Watch the full episode https://kube.fmhttps://ku.bz/yg_fkP0LN");
		expect(links).toEqual(["https://kube.fm", "https://ku.bz/yg_fkP0LN"]);
		expect(links.some((l) => l.includes("fmhttps"))).toBe(false);
		expect(linksOf("Episode kube.fmhttps://ku.bz/yg_fkP0LN")).toEqual(["https://ku.bz/yg_fkP0LN"]);
		expect(postTitleOf("Weekly digest #5\nCode Mode https://kube.fmhttps://ku.bz/x", "https://ku.bz/x")).toBe("Code Mode");
		expect(withLinksAsOrigins("see https://kube.fmhttps://ku.bz/x")).toBe("see https://kube.fm https://ku.bz");
		expect(mentionsOf("via kube.fmhttps://t.me/somechannel/5")).toEqual(["somechannel"]);
	});

	test("a link carried in another's path or query stays one link", () => {
		for (const url of ["https://www.google.com/url?q=https://example.com/a&sa=D", "https://web.archive.org/web/2024/https://example.com/a", "https://example.com/login?next=https://example.com/b"]) {
			expect(linksOf(`Read ${url} now`)).toEqual([canonicalUrl(url)]);
		}
	});

	test("a link to a page is the primary article before a link to a whole site", () => {
		expect(primaryLinkOf(["https://kube.fm", "https://ku.bz/yg_fkP0LN"])).toBe("https://ku.bz/yg_fkP0LN");
		expect(primaryLinkOf(["https://t.me/x/1", "https://kube.fm"])).toBe("https://kube.fm");
		expect(primaryLinkOf(["https://blog.example.com/a", "https://blog.example.com/b"])).toBe("https://blog.example.com/a");
	});

	test("knows a link shortener's host", () => {
		expect(isShortLink("https://ku.bz/yg_fkP0LN")).toBe(true);
		expect(isShortLink("https://bit.ly/abc")).toBe(true);
		expect(isShortLink("https://blog.example.com/ku.bz")).toBe(false);
	});

	test("names the channels a text mentions or links to", () => {
		expect(mentionsOf("via @arch_digest and https://t.me/cloud_notes/55, not https://t.me/joinchat/abc nor mail@example.com").sort()).toEqual(["arch_digest", "cloud_notes"]);
	});

	test("a bare link with a line is not original; a long own text is", () => {
		expect(isOriginal("Code mode https://blog.example.com/code-mode")).toBe(false);
		expect(isOriginal("Our own notes on caching layers, no link")).toBe(true);
		expect(isOriginal(`${"Why we moved from per-request connections to a pool. ".repeat(6)} https://blog.example.com/pool`)).toBe(true);
	});

	test("reads text only, cleaned, with its first line as a title", () => {
		const t = readArchText("Code​ mode\n\n\n\nhttps://blog.example.com/code-mode");
		expect(t.text).toBe("Code mode\n\nhttps://blog.example.com/code-mode");
		expect(t.primaryUrl).toBe("https://blog.example.com/code-mode");
		expect(firstLine(t.text)).toBe("Code mode");
	});
});

describe("titleOf", () => {
	test("one line of at most 200 characters, else the text's first words, else a fixed label", () => {
		expect(titleOf("  Rate\nlimiting\u0007 at the edge ", "x")).toBe("Rate limiting at the edge");
		const long = titleOf("word ".repeat(100), "");
		expect([...long].length).toBeLessThanOrEqual(TITLE_MAX);
		expect(long.endsWith("…")).toBe(true);
		const fallback = titleOf("", "Connection pools: why ten connections beat a hundred. ".repeat(5));
		expect(fallback.startsWith("Connection pools")).toBe(true);
		expect([...fallback].length).toBeLessThanOrEqual(80);
		expect(titleOf(" ", " ")).toBe(UNTITLED);
	});
});
