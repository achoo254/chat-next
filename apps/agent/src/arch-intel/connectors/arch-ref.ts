/**
 * A source's ref in the exact form Chat keeps it (server/internal/kb/arch_sources.go
 * archRef), so a candidate the machine proposes compares equal to the one Chat
 * lists as known; and the refs a link names (a GitHub repository, a Bluesky
 * profile, a subreddit), which the source scout counts.
 */
import type { ArchSourceKind } from "../arch-remote.ts";
import { canonicalUrl } from "../arch-text.ts";

const TELEGRAM = /^[a-z][a-z0-9_]{3,31}$/;
const GITHUB = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/;
const REDDIT = /^[a-z0-9][a-z0-9_]{1,20}$/;
const BLUESKY = /^[a-z0-9.-]{3,200}$/;
const REF_MAX = 200;

/** First path parts of github.com that are not an owner. */
const GITHUB_RESERVED = new Set([
	"about", "apps", "blog", "collections", "contact", "customer-stories", "enterprise", "events", "explore", "features", "issues", "login",
	"marketplace", "new", "notifications", "orgs", "organizations", "pricing", "pulls", "search", "security", "settings", "site", "sponsors",
	"topics", "trending", "users",
]);

/** `raw` as Chat would keep it for `kind`; undefined when Chat would refuse it. */
export function archRefOf(kind: ArchSourceKind, raw: string): string | undefined {
	let ref = raw.trim();
	if (/\p{Cc}/u.test(ref)) return undefined;
	let ok: boolean;
	switch (kind) {
		case "telegram":
			ref = ref.replace(/^@/, "").toLowerCase();
			ok = TELEGRAM.test(ref);
			break;
		case "rss": {
			let u: URL | undefined;
			try {
				u = new URL(ref);
			} catch {
				u = undefined;
			}
			ok = u !== undefined && (u.protocol === "https:" || u.protocol === "http:") && u.hostname !== "" && u.username === "" && u.password === "";
			break;
		}
		case "hn_query":
			ok = ref !== "";
			break;
		case "github_repo":
			ref = ref.toLowerCase();
			// "." and ".." are no repository name (the API path would step out of the owner). The server's archRef
			// does not refuse them yet; the machine never proposes or reads one.
			ok = GITHUB.test(ref) && !/\/\.{1,2}$/.test(ref);
			break;
		case "bluesky_actor":
			ref = ref.replace(/^@/, "").toLowerCase();
			ok = BLUESKY.test(ref);
			break;
		case "reddit_sub":
			ref = ref.toLowerCase().replace(/^r\//, "");
			ok = REDDIT.test(ref);
			break;
	}
	return ok && [...ref].length <= REF_MAX ? ref : undefined;
}

/** The key a ref is compared by: kind plus the ref (an RSS feed by its canonical URL). */
export function refKey(kind: ArchSourceKind, ref: string): string {
	return `${kind}:${kind === "rss" ? (canonicalUrl(ref) ?? ref).toLowerCase() : ref.toLowerCase()}`;
}

/** The GitHub repository a link points into ("owner/repo"); undefined for any other link. */
export function githubRepoOf(url: string): string | undefined {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return undefined;
	}
	if (u.hostname !== "github.com" && u.hostname !== "www.github.com") return undefined;
	const [owner, repo] = u.pathname.split("/").filter((p) => p !== "");
	if (owner === undefined || repo === undefined || GITHUB_RESERVED.has(owner.toLowerCase())) return undefined;
	return archRefOf("github_repo", `${owner}/${repo.replace(/\.git$/i, "")}`);
}

/** The Bluesky account a profile link names; undefined for any other link. */
export function blueskyActorOf(url: string): string | undefined {
	const m = /^https?:\/\/bsky\.app\/profile\/([^/?#]+)/i.exec(url);
	const handle = m?.[1];
	return handle === undefined || handle.startsWith("did:") ? undefined : archRefOf("bluesky_actor", handle);
}

/** The subreddit a Reddit link names; undefined for any other link. */
export function subredditOf(url: string): string | undefined {
	const m = /^https?:\/\/(?:www\.|old\.|new\.)?reddit\.com\/r\/([^/?#]+)/i.exec(url);
	return m?.[1] === undefined ? undefined : archRefOf("reddit_sub", m[1]);
}
