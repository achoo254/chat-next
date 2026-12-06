// The primary article is fetched from the public internet only: private,
// loopback, link-local, unique-local, CGNAT/tailnet, multicast and 0.0.0.0/8
// addresses are refused, whether written as a literal, behind a name that
// resolves to one, or behind a redirect; redirects are capped, bodies too.
// Pages are served by a local server that only these tests may reach (their
// `blocked` lets 127.0.0.1 through; the machine's own fetch never does).
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { articleOf, blockedReason, fetchArticle, FetchRefused, type Resolver, resolveShortLink } from "../../src/arch-intel/arch-fetch.ts";

describe("blockedReason", () => {
	test.each([
		["10.1.2.3", "private"],
		["172.16.0.1", "private"],
		["172.31.255.255", "private"],
		["192.168.1.1", "private"],
		["127.0.0.1", "loopback"],
		["169.254.169.254", "link_local"],
		["100.64.0.1", "cgnat"],
		["100.100.100.100", "cgnat"],
		["0.0.0.0", "this_network"],
		["0.1.2.3", "this_network"],
		["224.0.0.1", "multicast"],
		["255.255.255.255", "reserved"],
		["::1", "loopback"],
		["::", "unspecified"],
		["fe80::1", "link_local"],
		["fd00::1", "unique_local"],
		["fc12:3456::1", "unique_local"],
		["ff02::1", "multicast"],
		["::ffff:10.0.0.1", "private"],
		["::ffff:127.0.0.1", "loopback"],
		["64:ff9b::a9fe:a9fe", "link_local"],
	])("%s is refused (%s)", (address, reason) => {
		expect(blockedReason(address)).toBe(reason);
	});

	test.each(["93.184.216.34", "8.8.8.8", "100.128.0.1", "172.32.0.1", "2606:4700::6810:84e5"])("%s is public", (address) => {
		expect(blockedReason(address)).toBeUndefined();
	});
});

let server: http.Server;
let port = 0;
const hits: string[] = [];

beforeAll(async () => {
	server = http.createServer((req, res) => {
		hits.push(`${req.headers.host ?? ""}${req.url ?? ""}`);
		const path = req.url ?? "/";
		if (path === "/article") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(
				`<html><head><title>Code Mode: the better way to use MCP</title><script>alert("x")</script><style>p{}</style></head>` +
					`<body><nav>Home Blog</nav><article><h1>Code Mode</h1><p>Agents write code &amp; call APIs.</p><script>steal()</script></article></body></html>`,
			);
		} else if (path === "/short") {
			res.writeHead(301, { location: `http://public.test:${port}/landing?utm_source=tg` });
			res.end();
		} else if (path === "/to-telegram") {
			res.writeHead(302, { location: `http://t.me:${port}/somechannel` });
			res.end();
		} else if (path === "/to-private") {
			res.writeHead(302, { location: `http://internal.test:${port}/article` });
			res.end();
		} else if (path === "/to-literal") {
			res.writeHead(302, { location: "http://10.0.0.7/admin" });
			res.end();
		} else if (path.startsWith("/loop")) {
			const n = Number(path.slice(5) || "0");
			res.writeHead(302, { location: `/loop${n + 1}` });
			res.end();
		} else if (path === "/big") {
			res.writeHead(200, { "content-type": "text/html" });
			res.end("x".repeat(5000));
		} else if (path === "/binary") {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end("MZ");
		} else {
			res.writeHead(404);
			res.end();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Names the tests use: public.test is the local server; internal.test a private address. */
const resolve: Resolver = async (host) => {
	if (host === "public.test") return [{ address: "127.0.0.1", family: 4 }];
	if (host === "t.me") return [{ address: "127.0.0.1", family: 4 }];
	if (host === "internal.test") return [{ address: "10.0.0.5", family: 4 }];
	if (host === "mixed.test") return [{ address: "127.0.0.1", family: 4 }, { address: "192.168.0.9", family: 4 }];
	throw new Error("no such host");
};
/** As the machine's rule, except the local test server. */
const blocked = (address: string) => (address === "127.0.0.1" ? undefined : blockedReason(address));

async function refusal(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (err) {
		if (err instanceof FetchRefused) return err.code;
		throw err;
	}
	throw new Error("the fetch was not refused");
}

describe("resolveShortLink", () => {
	test("follows the redirects to the article, in canonical form, without reading it", async () => {
		expect(await resolveShortLink(`http://public.test:${port}/short`, { resolve, blocked })).toBe(`http://public.test:${port}/landing`);
	});

	test("a link that surely leads nowhere usable gives null: no redirect, a refused address, a loop, Telegram", async () => {
		expect(await resolveShortLink(`http://public.test:${port}/binary`, { resolve, blocked })).toBeNull();
		expect(await resolveShortLink(`http://public.test:${port}/to-private`, { resolve, blocked })).toBeNull();
		expect(await resolveShortLink(`http://public.test:${port}/loop`, { resolve, blocked })).toBeNull();
		expect(await resolveShortLink("http://10.0.0.1/x", { resolve })).toBeNull();
		expect(await resolveShortLink(`http://public.test:${port}/to-telegram`, { resolve, blocked })).toBeNull();
	});

	test("a failure that may pass gives undefined, so the link is asked again later", async () => {
		expect(await resolveShortLink("http://nowhere.test/x", { resolve, blocked })).toBeUndefined();
	});
});

describe("fetchArticle", () => {
	test("reads the title and the article's words only", async () => {
		const a = await fetchArticle(`http://public.test:${port}/article`, { resolve, blocked });
		expect(a.title).toBe("Code Mode: the better way to use MCP");
		expect(a.text).toContain("Agents write code & call APIs.");
		expect(a.text).not.toMatch(/alert|steal|Home Blog/);
	});

	test("refuses schemes other than http and https", async () => {
		expect(await refusal(fetchArticle("file:///etc/passwd", { resolve, blocked }))).toBe("bad_url");
		expect(await refusal(fetchArticle("ftp://public.test/x", { resolve, blocked }))).toBe("bad_url");
	});

	test("refuses a literal private, loopback or CGNAT address", async () => {
		expect(await refusal(fetchArticle("http://10.0.0.1/", { resolve }))).toBe("blocked_address");
		expect(await refusal(fetchArticle(`http://127.0.0.1:${port}/article`, { resolve }))).toBe("blocked_address");
		expect(await refusal(fetchArticle("http://100.100.1.1/", { resolve }))).toBe("blocked_address");
		expect(await refusal(fetchArticle("http://[::1]/", { resolve }))).toBe("blocked_address");
		expect(hits.filter((h) => h.endsWith("/article")).length).toBe(1);
	});

	test("refuses a name that resolves to a private address, before connecting", async () => {
		const before = hits.length;
		expect(await refusal(fetchArticle(`http://internal.test:${port}/article`, { resolve, blocked }))).toBe("blocked_address");
		// Any private address among a name's answers refuses it.
		expect(await refusal(fetchArticle(`http://mixed.test:${port}/article`, { resolve, blocked }))).toBe("blocked_address");
		expect(hits.length).toBe(before);
	});

	test("the machine's own rule refuses the local test server too", async () => {
		expect(await refusal(fetchArticle(`http://public.test:${port}/article`, { resolve }))).toBe("blocked_address");
	});

	test("checks every redirect again", async () => {
		expect(await refusal(fetchArticle(`http://public.test:${port}/to-private`, { resolve, blocked }))).toBe("blocked_address");
		expect(await refusal(fetchArticle(`http://public.test:${port}/to-literal`, { resolve, blocked }))).toBe("blocked_address");
	});

	test("follows at most 3 redirects", async () => {
		expect(await refusal(fetchArticle(`http://public.test:${port}/loop0`, { resolve, blocked }))).toBe("too_many_redirects");
	});

	test("caps the body and refuses what is not text", async () => {
		expect(await refusal(fetchArticle(`http://public.test:${port}/big`, { resolve, blocked, maxBytes: 1000 }))).toBe("too_large");
		expect(await refusal(fetchArticle(`http://public.test:${port}/binary`, { resolve, blocked }))).toBe("not_text");
		expect(await refusal(fetchArticle(`http://public.test:${port}/missing`, { resolve, blocked }))).toBe("http_status");
	});

	test("a name that does not resolve is refused", async () => {
		expect(await refusal(fetchArticle("http://nowhere.test/", { resolve, blocked }))).toBe("resolve_failed");
	});
});

describe("articleOf", () => {
	test("takes og:title and <main> when there is no <article>", () => {
		const page = articleOf(`<head><meta property="og:title" content="Rate limiting at the edge"><title>Blog</title></head><body><header>x</header><main><p>Token buckets &#38; leaky buckets.</p></main></body>`);
		expect(page.title).toBe("Rate limiting at the edge");
		expect(page.text).toBe("Token buckets & leaky buckets.");
	});
});
