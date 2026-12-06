// What a hostile or odd page, feed or redirect may not do to the Architecture
// reader: no pattern goes quadratic on a long tag or attribute (each case of
// ~200k characters is read well under a second); a feed whose CDATA quotes a
// whole HTML page with its DOCTYPE is still read, while a real declaration is
// refused; a redirect to another site drops the credentials, cookies and
// validators and never takes a credential from https to http; a body is read
// in the encoding it declares; "." and ".." are no GitHub repository.
import { describe, expect, test } from "vitest";
import { articleOf, charsetOf, decodeBody, FetchRefused, redirectHeaders, textOfHtml } from "../../src/arch-intel/arch-fetch.ts";
import { feedLinkOf } from "../../src/arch-intel/arch-scout-open.ts";
import { archRefOf, githubRepoOf } from "../../src/arch-intel/connectors/arch-ref.ts";
import { parseRedditFeed } from "../../src/arch-intel/connectors/reddit.ts";
import { parseFeed } from "../../src/arch-intel/connectors/rss.ts";
import { attributesOf, parseXml, XmlRefused } from "../../src/arch-intel/connectors/safe-xml.ts";

const BIG = 200_000;

/** Runs `f` and returns how long it took, in ms. */
function timed(f: () => unknown): number {
	const start = performance.now();
	f();
	return performance.now() - start;
}

describe("no quadratic pattern on long tags and attributes", () => {
	test.each([
		["an attribute name without '='", () => parseXml(`<rss ${"a".repeat(BIG)}><channel/></rss>`)],
		["many attribute-like words", () => parseXml(`<rss ${"a b ".repeat(BIG / 4)}><channel/></rss>`)],
		["a long tag in a feed entry's HTML", () => parseFeed(`<rss><channel><item><title>t</title><description>${"&lt;a ".repeat(BIG / 6)}</description></item></channel></rss>`, "https://x.example.com/")],
		["text full of '<'", () => textOfHtml("<".repeat(BIG))],
		["an unclosed tag in HTML", () => textOfHtml(`<a ${"x".repeat(BIG)}`)],
		["a home page of '<link' without '>'", () => feedLinkOf(`<link ${"rel=alternate ".repeat(BIG / 14)}`, "https://x.example.com/")],
		["a home page of many '<link'", () => feedLinkOf("<link".repeat(BIG / 5), "https://x.example.com/")],
		["a page of unclosed scripts and comments", () => articleOf(`${"<script".repeat(BIG / 7)}${"<!--".repeat(BIG / 4)}`)],
		["a page of '<meta' and '<title'", () => articleOf(`${"<meta property=x ".repeat(BIG / 17)}${"<title".repeat(BIG / 6)}`)],
		["a Reddit entry of '[link]' anchors", () => parseRedditFeed(`<feed><entry><id>t3_a</id><title>t</title><content>${"&lt;a href=x ".repeat(BIG / 14)}&gt;[link]&lt;/a&gt;</content></entry></feed>`)],
	])("%s", (_name, f) => {
		expect(timed(f)).toBeLessThan(1000);
	});

	test("attributes are read in one pass; a huge tag keeps none", () => {
		expect(attributesOf(` rel="alternate" type='application/rss+xml' href=/feed.xml`)).toEqual({ rel: "alternate", type: "application/rss+xml", href: "/feed.xml" });
		expect(attributesOf(` href="x" ${"a".repeat(20_000)}`)).toEqual({});
	});
});

describe("declarations", () => {
	test("a DOCTYPE quoted inside CDATA is text, not a declaration", () => {
		const feed = parseFeed(
			`<rss><channel><item><title>Page</title><guid>p1</guid><description><![CDATA[<!DOCTYPE html><html><body><p>Full page &amp; more</p></body></html>]]></description></item></channel></rss>`,
			"https://x.example.com/",
		);
		expect(feed[0]?.text).toContain("Full page & more");
	});

	test("a real DOCTYPE or ENTITY is refused", () => {
		expect(() => parseXml(`<!DOCTYPE rss><rss/>`)).toThrow(XmlRefused);
		expect(() => parseXml(`<rss><!ENTITY x "y"></rss>`)).toThrow(XmlRefused);
	});
});

describe("redirects", () => {
	const headers = { authorization: "Bearer t", cookie: "c=1", "if-none-match": '"v1"', "if-modified-since": "x", accept: "application/json", "user-agent": "ua" };

	test("to another site: credentials, cookies and validators are dropped", () => {
		expect(redirectHeaders(new URL("https://api.example.com/a"), new URL("https://cdn.example.net/b"), headers)).toEqual({ accept: "application/json", "user-agent": "ua" });
		expect(redirectHeaders(new URL("https://api.example.com/a"), new URL("https://api.example.com/b"), headers)).toEqual(headers);
	});

	test("never from https to http with a credential", () => {
		expect(() => redirectHeaders(new URL("https://api.example.com/a"), new URL("http://api.example.com/a"), headers)).toThrow(FetchRefused);
		expect(redirectHeaders(new URL("https://x.example.com/"), new URL("http://x.example.com/"), { accept: "*/*" })).toEqual({ accept: "*/*" });
	});
});

describe("encodings", () => {
	test("the Content-Type's charset, else the XML declaration's, else UTF-8", () => {
		const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
		expect(charsetOf("text/html; charset=ISO-8859-1", latin)).toBe("iso-8859-1");
		expect(decodeBody(latin, "text/plain; charset=windows-1252")).toBe("café");
		const xml = Buffer.concat([Buffer.from(`<?xml version="1.0" encoding="windows-1252"?><t>`), latin, Buffer.from("</t>")]);
		expect(decodeBody(xml, "application/rss+xml")).toContain("café");
		expect(decodeBody(Buffer.from("héllo"), "application/json")).toBe("héllo");
		expect(decodeBody(Buffer.from("héllo"), "text/html; charset=no-such-thing")).toBe("héllo");
	});
});

describe("GitHub refs", () => {
	test('"." and ".." are no repository', () => {
		expect(archRefOf("github_repo", "example/..")).toBeUndefined();
		expect(archRefOf("github_repo", "example/.")).toBeUndefined();
		expect(archRefOf("github_repo", "example/.github")).toBe("example/.github");
		expect(githubRepoOf("https://github.com/example/../x")).not.toBe("example/..");
	});
});
