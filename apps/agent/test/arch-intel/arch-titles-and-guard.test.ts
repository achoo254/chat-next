// Two things seen on real channels. A post whose article could not be fetched
// (a site that refuses readers) must not be titled by its greeting: the words
// before its link, else the nearest line above that is not a greeting or emoji,
// else the link's own slug. And the secret guard of the Architecture questions
// must not refuse a post for a long slug in a link or for a path of the
// poster's own systems, while it still refuses real secret shapes.
import { describe, expect, test } from "vitest";
import { outboundBody } from "../../src/advisor/advisor-outbound.ts";
import { archBody } from "../../src/arch-intel/arch-score.ts";
import { isChatterLine, postTitleOf, slugTitle } from "../../src/arch-intel/arch-text.ts";
import { createSensitiveCheck } from "../../src/safety/sensitive-paths.ts";

const MEDIUM = "https://medium.example.com/@SomeWriter/How-We-Cut-Our-API-Latency-By-90-Percent-With-Redis-Caching-36adddb349cc";

describe("postTitleOf", () => {
	test.each([
		["Good morning people 👋\n\nHow we cut API latency with Redis\nhttps://blog.example.com/latency", "https://blog.example.com/latency", "How we cut API latency with Redis"],
		["Happy new year 🥳\nhttps://blog.example.com/how-we-sharded-postgres-36adddb349cc", "https://blog.example.com/how-we-sharded-postgres-36adddb349cc", "How we sharded postgres"],
		["Chào cả nhà ☀️\nThiết kế rate limit cho API: https://blog.example.com/rl", "https://blog.example.com/rl", "Thiết kế rate limit cho API"],
		["🔥🔥🔥\n📌 Connection pooling explained → https://blog.example.com/pool", "https://blog.example.com/pool", "Connection pooling explained"],
		["Hello world in Rust, the async way\nhttps://blog.example.com/hello", "https://blog.example.com/hello", "Hello world in Rust, the async way"],
		// A link label is not a title: the words before it are.
		["Faster pod startup with image streaming\n\nThe team cut cold starts by half.\n\nMore: https://go.example.com/a1", "https://go.example.com/a1", "The team cut cold starts by half."],
		["Zero-downtime Postgres upgrades. Read more → https://go.example.com/b2", "https://go.example.com/b2", "Zero-downtime Postgres upgrades."],
		["Шардирование без боли\nПодробнее: https://go.example.com/c3", "https://go.example.com/c3", "Шардирование без боли"],
		["Thiết kế hàng đợi cho API\nXem thêm https://go.example.com/d4", "https://go.example.com/d4", "Thiết kế hàng đợi cho API"],
		// A real title that only starts or ends like a label stays.
		["More than one way to shard\nhttps://go.example.com/e5", "https://go.example.com/e5", "More than one way to shard"],
	])("%#", (text, url, title) => {
		expect(postTitleOf(text, url)).toBe(title);
	});

	test("without a link: the first line that is not chatter; long titles are cut to 200", () => {
		expect(postTitleOf("Good evening folks!\nEvent sourcing pitfalls", undefined)).toBe("Event sourcing pitfalls");
		expect([...postTitleOf(`${"word ".repeat(100)}\nhttps://blog.example.com/x`, "https://blog.example.com/x")].length).toBeLessThanOrEqual(200);
	});

	test("greetings and real titles told apart", () => {
		for (const chatter of ["Good morning people", "Happy new year 🥳", "gm", "👋👋", "Xin chào mọi người!", "Hey team"]) expect(isChatterLine(chatter)).toBe(true);
		for (const title of ["Morning standups considered harmful", "Happy path testing in Go", "Hello world in Rust", "Hi-performance queues"]) expect(isChatterLine(title)).toBe(false);
		expect(slugTitle("https://blog.example.com/a/b")).toBe("");
	});
});

describe("the Architecture questions' secret guard", () => {
	const article = (text: string) => ({ title: "A post", text, host: "medium.example.com" });

	test("the shared guard, as it was called, refused these: a slug read as a random token, a path of the poster's server on a macOS or Linux reader", () => {
		const ask = (context: string, isSensitive: (p: string) => boolean) => outboundBody({ kind: "decision", question: "q", options: ["a", "b"], context }, isSensitive).ok;
		expect(ask(`Read this: ${MEDIUM}`, createSensitiveCheck())).toBe(false);
		// As a reader on macOS or Linux judges /etc (sensitive-paths.ts lists it there).
		expect(ask("Put it in /etc/nginx/conf.d", (p) => p.startsWith("/etc"))).toBe(false);
	});

	test.each([
		["a long mixed-case slug with an id in a link", `Read this: ${MEDIUM}?source=rss----a1b2c3d4e5f6---4`],
		["a slash between words", "Our CI / CD pipeline and read / write split"],
		["the poster's own paths", "Put it in /etc/nginx/conf.d and logs go to /var/log/app; never ~/.ssh on prod"],
		["a code sample without secrets", "const pool = new Pool({ max: 20, idleTimeoutMillis: 30000 });"],
	])("does not refuse %s", (_name, text) => {
		const body = archBody(article(text), ["pgx"]);
		expect(body).toBeDefined();
		// The link goes as its origin only.
		expect(body?.context ?? "").not.toContain("36adddb349cc");
	});

	test.each([
		["a GitHub token", `token ghp_${"A1b2C3d4E5".repeat(4)}`],
		["an AWS key", "AKIAABCDEFGHIJKLMNOP"], // secret-approved: made-up value, the test checks it is refused
		["a private key block", "-----BEGIN PRIVATE KEY-----\nMIIEv..."],
		["a password assignment", "db_password = 'Sup3rS3cretPass'"],
		["a random token in the text", "key: Zx9Qw7Er5Ty3Ui1Op8As6Df4Gh2Jk0LzXcVbNm"],
		["a credential in a link", "https://admin:hunter22@db.example.com/"], // secret-approved: made-up value, the test checks it is refused
	])("still refuses %s", (_name, text) => {
		expect(archBody(article(text), [])).toBeUndefined();
	});
});
