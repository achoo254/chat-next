// The reference of an architecture source (ADR 0042) as the user types it in
// «Thêm nguồn», checked and normalised by the same rules as the server
// (server/internal/kb/arch_sources.go, archRef) so a refusal shows before the
// call, plus the address forms people paste (a GitHub repository, a Bluesky
// profile, a subreddit, a t.me link). Also the page a source's reference
// opens on, built only from a reference that passes those rules. Pure
// functions only.
import type { KbArchSourceKindName } from "../kb/kb-arch-sources-api.ts";
import { telegramRef } from "./architecture-model.ts";

/** The kinds the user may add, in the order the selector lists them. */
export const ARCH_ADD_KINDS: readonly KbArchSourceKindName[] = ["telegram", "rss", "hnQuery", "githubRepo", "blueskyActor", "redditSub"];

/** What the reading machine is told to run when it has no Bluesky keys (read error no_credentials, Bluesky sources only). */
export const ARCH_CREDENTIALS_COMMAND = "tunelo arch-credentials set bluesky";

/** The server's longest reference, in characters. */
export const ARCH_REF_MAX_LENGTH = 200;

// The server's patterns (archGitHubRef, archBlueskyRef, archRedditRef), on lower-case text.
const GITHUB_REF = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/;
const BLUESKY_REF = /^[a-z0-9.-]{3,200}$/;
const REDDIT_REF = /^[a-z0-9][a-z0-9_]{1,20}$/;
/** Go's unicode.IsControl (C0, DEL and C1), or a lone surrogate that is not valid UTF-8. */
function hasControlOrBroken(text: string): boolean {
	for (const ch of text) {
		const code = ch.codePointAt(0) ?? 0;
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || (code >= 0xd800 && code <= 0xdfff)) return true;
	}
	return false;
}

const GITHUB_HOSTS = new Set(["github.com", "www.github.com"]);
const BLUESKY_HOSTS = new Set(["bsky.app", "www.bsky.app"]);
const REDDIT_HOSTS = new Set(["reddit.com", "www.reddit.com", "old.reddit.com", "new.reddit.com"]);

/**
 * The path segments of `text` when it is an address on one of `hosts` (with or without "https://"); null when it is
 * not such an address, so the caller reads it as a bare reference.
 */
function pathOn(text: string, hosts: ReadonlySet<string>): string[] | null {
	const bare = text.replace(/^https?:\/\//i, "");
	const host = bare.split(/[/?#]/, 1)[0]?.toLowerCase() ?? "";
	if (!hosts.has(host)) return null;
	let url: URL;
	try {
		url = new URL(`https://${bare}`);
	} catch {
		return null;
	}
	return url.pathname
		.split("/")
		.filter((p) => p !== "")
		.map((p) => {
			try {
				return decodeURIComponent(p);
			} catch {
				return p;
			}
		});
}

/** A feed address as the server takes it: http or https, a host, no user name or password. */
function isFeedUrl(text: string): boolean {
	// Go parses "https:host" as an opaque address without a host, where the browser would add the slashes.
	if (!/^https?:\/\//i.test(text)) return false;
	// Go's url.Parse sets a user for any "@" in the authority, even an empty one the browser drops.
	const authority = text.replace(/^https?:\/\//i, "").split(/[/?#]/, 1)[0] ?? "";
	if (authority.includes("@")) return false;
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return false;
	}
	return (url.protocol === "https:" || url.protocol === "http:") && url.hostname !== "";
}

function githubRef(text: string): string | null {
	const parts = pathOn(text, GITHUB_HOSTS);
	let ref = text;
	if (parts !== null) {
		const [owner, name] = parts;
		if (owner === undefined || name === undefined) return null;
		ref = `${owner}/${name.replace(/\.git$/i, "")}`;
	}
	ref = ref.toLowerCase();
	// "." and ".." are no repository name (the path would step out of the owner).
	return GITHUB_REF.test(ref) && !/\/\.{1,2}$/.test(ref) ? ref : null;
}

function blueskyRef(text: string): string | null {
	const parts = pathOn(text, BLUESKY_HOSTS);
	let ref = text;
	if (parts !== null) {
		if (parts[0] !== "profile" || parts[1] === undefined) return null;
		ref = parts[1];
	}
	ref = ref.replace(/^@/, "").toLowerCase();
	return BLUESKY_REF.test(ref) ? ref : null;
}

function redditRef(text: string): string | null {
	const parts = pathOn(text, REDDIT_HOSTS);
	let ref = text;
	if (parts !== null) {
		if (parts[0]?.toLowerCase() !== "r" || parts[1] === undefined) return null;
		ref = parts[1];
	}
	// As the server: "r/" comes off before the text is lowered, so "R/name" stays refused.
	ref = ref.replace(/^r\//, "").toLowerCase();
	return REDDIT_REF.test(ref) ? ref : null;
}

/** The reference the server stores for what the user typed as a source of `kind`; null when the server would refuse it. */
export function sourceRef(kind: KbArchSourceKindName, raw: string): string | null {
	const text = raw.trim();
	if (hasControlOrBroken(text)) return null;
	let ref: string | null;
	switch (kind) {
		case "telegram":
			ref = telegramRef(text);
			break;
		case "rss":
			ref = isFeedUrl(text) ? text : null;
			break;
		case "hnQuery":
			ref = text === "" ? null : text;
			break;
		case "githubRepo":
			ref = githubRef(text);
			break;
		case "blueskyActor":
			ref = blueskyRef(text);
			break;
		case "redditSub":
			ref = redditRef(text);
			break;
	}
	return ref !== null && [...ref].length <= ARCH_REF_MAX_LENGTH ? ref : null;
}

/** The page a source opens on: always http(s) and built from a reference the server's rules accept; null otherwise. */
export function sourceUrl(source: { readonly kind: KbArchSourceKindName | null; readonly ref: string }): string | null {
	if (source.kind === null) return null;
	const ref = sourceRef(source.kind, source.ref);
	if (ref === null) return null;
	switch (source.kind) {
		case "telegram":
			return `https://t.me/${encodeURIComponent(ref)}`;
		case "rss":
			return new URL(ref).href;
		case "hnQuery":
			return `https://hn.algolia.com/?q=${encodeURIComponent(ref)}`;
		case "githubRepo":
			return `https://github.com/${ref.split("/").map(encodeURIComponent).join("/")}`;
		case "blueskyActor":
			return `https://bsky.app/profile/${encodeURIComponent(ref)}`;
		case "redditSub":
			return `https://www.reddit.com/r/${encodeURIComponent(ref)}/`;
	}
}
