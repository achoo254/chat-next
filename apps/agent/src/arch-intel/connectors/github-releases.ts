/**
 * A GitHub repository's releases, without a token (60 requests an hour for
 * the machine's address): the newest GITHUB_PER_PAGE, drafts left out. GitHub
 * counts what is left (X-RateLimit-Remaining) and when the count starts again
 * (X-RateLimit-Reset): once nothing is left, no repository is asked until
 * then. The cursor is the newest release's publication time (ISO); title =
 * "{repo} {tag}", text = the release notes, cut.
 */
import type { ArchHttp } from "../arch-fetch.ts";
import { canonicalUrl } from "../arch-text.ts";
import { archRefOf } from "./arch-ref.ts";
import { type Connector, ConnectorError, type ConnectorPost, isRecord, jsonOf, newestIso, num, type PollResult, type PollTarget, postText, postTitle, resetAt, send, statusError, str, timeOf } from "./connector.ts";

export const GITHUB_API = "https://api.github.com";
export const GITHUB_PER_PAGE = 10;
/** A rate limit without a reset time is waited out this long. */
const DEFAULT_WAIT_MS = 15 * 60_000;

function releasePost(repo: string, raw: unknown): ConnectorPost | undefined {
	if (!isRecord(raw) || raw.draft === true) return undefined;
	const id = num(raw.id);
	const tag = str(raw.tag_name).trim();
	const published = timeOf(str(raw.published_at) || str(raw.created_at));
	if (id <= 0 || tag === "") return undefined;
	const name = str(raw.name).trim();
	const title = postTitle(`${repo} ${tag}${name !== "" && name !== tag ? ` – ${name}` : ""}`);
	const url = canonicalUrl(str(raw.html_url)) ?? `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`;
	const text = postText(str(raw.body)) || title;
	return { id: String(id), url, title, text, publishedAt: published, socialScore: 0, original: true };
}

export class GitHubReleasesConnector implements Connector {
	readonly kind = "github_repo" as const;
	private limitedTill = 0;

	constructor(
		private readonly http: ArchHttp,
		private readonly now: () => number = Date.now,
	) {}

	missingCredentials(): boolean {
		return false;
	}

	limitedUntil(): number {
		return this.limitedTill > this.now() ? this.limitedTill : 0;
	}

	async poll(target: PollTarget, cursor: string | undefined, signal: AbortSignal): Promise<PollResult> {
		if (this.limitedUntil() > 0) throw new ConnectorError("rate_limited", "waiting for the reset");
		const repo = archRefOf("github_repo", target.ref);
		if (repo === undefined) throw new ConnectorError("bad_ref");
		const res = await send(this.http, { url: `${GITHUB_API}/repos/${repo}/releases?per_page=${GITHUB_PER_PAGE}`, headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" } }, signal);
		const remaining = res.headers["x-ratelimit-remaining"];
		const reset = resetAt(res.headers["x-ratelimit-reset"], this.now(), false);
		if (remaining === "0") this.limitedTill = reset ?? this.now() + DEFAULT_WAIT_MS;
		if ((res.status === 403 || res.status === 429) && (remaining === "0" || res.headers["retry-after"] !== undefined)) {
			const retry = resetAt(res.headers["retry-after"], this.now(), true);
			this.limitedTill = Math.max(this.limitedTill, retry ?? reset ?? this.now() + DEFAULT_WAIT_MS);
			throw new ConnectorError("rate_limited", String(res.status));
		}
		if (res.status < 200 || res.status >= 300) throw statusError(res.status);
		const raw = jsonOf(res);
		if (!Array.isArray(raw)) throw new ConnectorError("bad_response", "not a list");
		const posts = raw.map((r) => releasePost(repo, r)).filter((p): p is ConnectorPost => p !== undefined);
		return { posts, cursor: newestIso(posts, cursor, this.now()) };
	}
}
