// The reference typed for each kind of architecture source, checked and
// normalised by the server's rules (archRef in server/internal/kb), with the
// address forms people paste, and the safe page a source opens on.
import { describe, expect, it } from "vitest";
import { ARCH_ADD_KINDS, ARCH_REF_MAX_LENGTH, sourceRef, sourceUrl } from "../../src/architecture/architecture-source-refs.ts";
import type { KbArchSourceKindName } from "../../src/kb/kb-arch-sources-api.ts";

const CASES: readonly (readonly [KbArchSourceKindName, string, string | null])[] = [
	// Telegram: name, @name, t.me links; never an invite link.
	["telegram", "  @Arch_Channel ", "arch_channel"],
	["telegram", "https://t.me/s/arch_channel", "arch_channel"],
	["telegram", "t.me/arch_channel", "arch_channel"],
	["telegram", "https://t.me/+invite", null],
	["telegram", "abc", null],
	// RSS: http(s) with a host, no user info, kept as typed (trimmed).
	["rss", " https://blog.example.com/Feed.xml ", "https://blog.example.com/Feed.xml"],
	["rss", "http://blog.example.com/rss?x=1", "http://blog.example.com/rss?x=1"],
	["rss", "HTTPS://blog.example.com/feed", "HTTPS://blog.example.com/feed"],
	["rss", "https://user:pw@blog.example.com/feed", null],
	["rss", "https://@blog.example.com/feed", null],
	["rss", "https:blog.example.com/feed", null],
	["rss", "ftp://blog.example.com/feed", null],
	["rss", "javascript:alert(1)", null],
	["rss", "blog.example.com/feed", null],
	["rss", "https://", null],
	// Hacker News: any text that is not empty.
	["hnQuery", "  connection pool  ", "connection pool"],
	["hnQuery", "   ", null],
	["hnQuery", "a\u0007b", null],
	["hnQuery", "a\u0085b", null],
	["hnQuery", "a\ud800b", null],
	// GitHub: owner/name lowered, or a github.com address.
	["githubRepo", "Cloudflare/Workerd", "cloudflare/workerd"],
	["githubRepo", "https://github.com/Cloudflare/workerd", "cloudflare/workerd"],
	["githubRepo", "https://www.github.com/cloudflare/workerd.git", "cloudflare/workerd"],
	["githubRepo", "github.com/cloudflare/workerd/tree/main", "cloudflare/workerd"],
	["githubRepo", "https://github.com/cloudflare", null],
	["githubRepo", "example/..", null],
	["githubRepo", "example/.", null],
	["githubRepo", "example/.config", "example/.config"],
	["githubRepo", "-bad/repo", null],
	["githubRepo", "owner/re po", null],
	["githubRepo", "a/b/c", null],
	// Bluesky: a handle without its @, or a bsky.app profile address.
	["blueskyActor", "@Jay.Bsky.Team", "jay.bsky.team"],
	["blueskyActor", "https://bsky.app/profile/jay.bsky.team", "jay.bsky.team"],
	["blueskyActor", "https://bsky.app/profile/@jay.bsky.team", "jay.bsky.team"],
	["blueskyActor", "https://bsky.app/jay.bsky.team", null],
	["blueskyActor", "did:plc:abc123", null],
	["blueskyActor", "ab", null],
	// Reddit: a name without its r/, or a reddit.com address.
	["redditSub", "r/golang", "golang"],
	["redditSub", "Golang", "golang"],
	["redditSub", "https://www.reddit.com/r/ExperiencedDevs/", "experienceddevs"],
	["redditSub", "old.reddit.com/r/golang/top", "golang"],
	["redditSub", "R/golang", null],
	["redditSub", "https://www.reddit.com/user/someone", null],
	["redditSub", "g", null],
	["redditSub", "_golang", null],
];

describe("sourceRef", () => {
	it.each(CASES)("%s %j gives %j", (kind, raw, want) => {
		expect(sourceRef(kind, raw)).toBe(want);
	});

	it("refuses a reference longer than the server's limit, for every kind", () => {
		const long = "a".repeat(ARCH_REF_MAX_LENGTH + 1);
		expect(sourceRef("hnQuery", "a".repeat(ARCH_REF_MAX_LENGTH))).not.toBeNull();
		expect(sourceRef("hnQuery", long)).toBeNull();
		expect(sourceRef("rss", `https://x.example/${long}`)).toBeNull();
		expect(sourceRef("blueskyActor", long)).toBeNull();
	});

	it("lists every kind the server takes", () => {
		expect(ARCH_ADD_KINDS).toEqual(["telegram", "rss", "hnQuery", "githubRepo", "blueskyActor", "redditSub"]);
	});
});

describe("sourceUrl", () => {
	it("builds the source's own http(s) page", () => {
		expect(sourceUrl({ kind: "telegram", ref: "arch_channel" })).toBe("https://t.me/arch_channel");
		expect(sourceUrl({ kind: "rss", ref: "https://blog.example.com/feed" })).toBe("https://blog.example.com/feed");
		expect(sourceUrl({ kind: "hnQuery", ref: "rate limit&x" })).toBe("https://hn.algolia.com/?q=rate%20limit%26x");
		expect(sourceUrl({ kind: "githubRepo", ref: "cloudflare/workerd" })).toBe("https://github.com/cloudflare/workerd");
		expect(sourceUrl({ kind: "blueskyActor", ref: "jay.bsky.team" })).toBe("https://bsky.app/profile/jay.bsky.team");
		expect(sourceUrl({ kind: "redditSub", ref: "golang" })).toBe("https://www.reddit.com/r/golang/");
	});

	it("gives no link for an unsafe or unknown reference", () => {
		expect(sourceUrl({ kind: "rss", ref: "javascript:alert(1)" })).toBeNull();
		expect(sourceUrl({ kind: "rss", ref: "https://u:p@evil.example/feed" })).toBeNull();
		expect(sourceUrl({ kind: "githubRepo", ref: "../../evil" })).toBeNull();
		expect(sourceUrl({ kind: null, ref: "anything" })).toBeNull();
	});
});
