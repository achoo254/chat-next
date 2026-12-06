/**
 * A Bluesky account's posts (app.bsky.feed.getAuthorFeed, replies left out),
 * read with the owner's app password: one session (createSession at
 * bsky.social) for every source, refreshed when Bluesky says its token
 * expired, made again when the credential changed. Without a credential the
 * connector asks nothing (no_credentials); a refused sign-in is not tried
 * again for an hour (Bluesky caps sign-ins tightly). A post with an external
 * link (an embedded card or a link in its text) gets that link as its url;
 * social score = likes + reposts; the cursor is the newest post's indexedAt.
 */
import type { ArchHttp, GuardedResponse } from "../arch-fetch.ts";
import { canonicalUrl, hostOf } from "../arch-text.ts";
import type { CredentialSource } from "./arch-credentials.ts";
import { type Connector, ConnectorError, type ConnectorPost, isRecord, jsonOf, newestIso, num, type PollResult, type PollTarget, postText, postTitle, resetAt, send, statusError, str, timeOf } from "./connector.ts";

export const BLUESKY_SERVICE = "https://bsky.social";
const FEED_LIMIT = 30;
/** After a refused sign-in, none is tried again before this. */
export const BLUESKY_LOGIN_BACKOFF_MS = 60 * 60_000;
const DEFAULT_WAIT_MS = 15 * 60_000;
/** Bluesky's own hosts: a link there is not an article. */
const OWN_HOSTS = ["bsky.app", "bsky.social", "go.bsky.app"];

interface Session {
	access: string;
	refresh: string;
	/** The credential's setAt the session was made with. */
	version: number;
}

/** Bluesky's error name of an answer ("ExpiredToken"…); "" when it gives none. */
function errorName(res: GuardedResponse): string {
	try {
		const raw = JSON.parse(res.body) as unknown;
		return isRecord(raw) ? str(raw.error).slice(0, 60) : "";
	} catch {
		return "";
	}
}

function linkOf(raw: string): string | undefined {
	const url = canonicalUrl(raw);
	if (url === undefined) return undefined;
	const host = hostOf(url);
	return OWN_HOSTS.some((h) => host === h || host.endsWith(`.${h}`)) ? undefined : url;
}

/** The external card of an embed (a plain card, or one beside media); undefined when there is none. */
function externalOf(embed: unknown): { uri: string; title: string } | undefined {
	if (!isRecord(embed)) return undefined;
	const ext = isRecord(embed.external) ? embed.external : isRecord(embed.media) && isRecord(embed.media.external) ? embed.media.external : undefined;
	return ext ? { uri: str(ext.uri), title: str(ext.title) } : undefined;
}

/** The links of a post's text (its link facets). */
function facetLinks(record: Record<string, unknown>): string[] {
	const out: string[] = [];
	for (const f of Array.isArray(record.facets) ? record.facets : []) {
		if (!isRecord(f) || !Array.isArray(f.features)) continue;
		for (const feat of f.features) if (isRecord(feat) && str(feat.$type) === "app.bsky.richtext.facet#link") out.push(str(feat.uri));
	}
	return out;
}

export function feedPost(item: unknown, actor: string): ConnectorPost | undefined {
	if (!isRecord(item) || !isRecord(item.post)) return undefined;
	const post = item.post;
	const record = isRecord(post.record) ? post.record : {};
	const uri = str(post.uri);
	if (!uri.startsWith("at://")) return undefined;
	const repost = isRecord(item.reason) && str(item.reason.$type).endsWith("#reasonRepost") ? item.reason : undefined;
	const card = externalOf(post.embed);
	const url = (card ? linkOf(card.uri) : undefined) ?? facetLinks(record).map(linkOf).find((u) => u !== undefined);
	const text = postText(str(record.text));
	const title = card && url !== undefined ? postTitle(card.title) : "";
	if (text === "" && title === "") return undefined;
	const author = isRecord(post.author) ? str(post.author.handle).toLowerCase() : "";
	const publishedAt = timeOf(str(repost?.indexedAt) || str(post.indexedAt) || str(record.createdAt));
	return {
		id: uri.slice(0, 500),
		...(url !== undefined ? { url } : {}),
		...(title !== "" ? { title } : {}),
		text: text || title,
		publishedAt,
		socialScore: Math.max(0, Math.round(num(post.likeCount) + num(post.repostCount))),
		original: repost === undefined,
		...(author !== "" && author !== actor ? { author: { kind: "bluesky_actor" as const, ref: author } } : {}),
	};
}

export class BlueskyConnector implements Connector {
	readonly kind = "bluesky_actor" as const;
	private session: Session | undefined;
	/** The sign-in or refresh under way: every poll waiting for a session shares it (never two at once). */
	private signing: Promise<string> | undefined;
	private limitedTill = 0;
	private loginRefusedAt = 0;

	constructor(
		private readonly http: ArchHttp,
		private readonly credentials: CredentialSource,
		private readonly now: () => number = Date.now,
	) {}

	missingCredentials(): boolean {
		return this.credentials.setAt("bluesky") === 0;
	}

	limitedUntil(): number {
		return this.limitedTill > this.now() ? this.limitedTill : 0;
	}

	async poll(target: PollTarget, cursor: string | undefined, signal: AbortSignal): Promise<PollResult> {
		const version = this.credentials.setAt("bluesky");
		if (version === 0) {
			this.session = undefined;
			throw new ConnectorError("no_credentials");
		}
		if (this.limitedUntil() > 0) throw new ConnectorError("rate_limited", "waiting for the reset");
		if (this.session?.version !== version) this.session = undefined;
		const url = `${BLUESKY_SERVICE}/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(target.ref)}&limit=${FEED_LIMIT}&filter=posts_no_replies`;
		const access = await this.signedIn(version, signal);
		let res = await this.get(url, access, signal);
		if (this.expired(res)) {
			res = await this.get(url, await this.renewed(access, version, signal), signal);
		}
		this.noteLimit(res);
		if (res.status < 200 || res.status >= 300) throw statusError(res.status === 400 ? 404 : res.status);
		const raw = jsonOf(res);
		if (!isRecord(raw) || !Array.isArray(raw.feed)) throw new ConnectorError("bad_response", "no feed");
		const posts = raw.feed.map((it) => feedPost(it, target.ref)).filter((p): p is ConnectorPost => p !== undefined);
		return { posts, cursor: newestIso(posts, cursor, this.now()) };
	}

	private get(url: string, access: string, signal: AbortSignal): Promise<GuardedResponse> {
		return send(this.http, { url, headers: { accept: "application/json", authorization: `Bearer ${access}` } }, signal);
	}

	private expired(res: GuardedResponse): boolean {
		if (res.status !== 400 && res.status !== 401) return false;
		const name = errorName(res);
		return res.status === 401 || name === "ExpiredToken" || name === "InvalidToken";
	}

	private noteLimit(res: GuardedResponse): void {
		if (res.status !== 429) return;
		this.limitedTill = resetAt(res.headers["ratelimit-reset"], this.now(), false) ?? this.now() + DEFAULT_WAIT_MS;
		throw new ConnectorError("rate_limited", "429");
	}

	/** Runs one sign-in or refresh at a time; a poll arriving meanwhile waits for the same one. */
	private shared(run: () => Promise<string>): Promise<string> {
		this.signing ??= run().finally(() => {
			this.signing = undefined;
		});
		return this.signing;
	}

	/** The session's access token, signing in when there is none. */
	private async signedIn(version: number, signal: AbortSignal): Promise<string> {
		if (this.signing !== undefined) return this.signing;
		if (this.session !== undefined) return this.session.access;
		return this.shared(() => this.login(version, signal));
	}

	/** A fresh access token in place of `stale`: refreshed, else signed in again (once, however many polls ask). */
	private async renewed(stale: string, version: number, signal: AbortSignal): Promise<string> {
		if (this.signing !== undefined) return this.signing;
		// Another poll renewed it already.
		if (this.session !== undefined && this.session.access !== stale) return this.session.access;
		return this.shared(async () => {
			const refresh = this.session?.refresh;
			this.session = undefined;
			if (refresh !== undefined) {
				const res = await send(this.http, { url: `${BLUESKY_SERVICE}/xrpc/com.atproto.server.refreshSession`, method: "POST", headers: { accept: "application/json", authorization: `Bearer ${refresh}` } }, signal);
				this.noteLimit(res);
				if (res.status >= 200 && res.status < 300) return this.keep(res, version);
			}
			return this.login(version, signal);
		});
	}

	private async login(version: number, signal: AbortSignal): Promise<string> {
		if (this.loginRefusedAt > 0 && this.loginRefusedAt >= version && this.now() - this.loginRefusedAt < BLUESKY_LOGIN_BACKOFF_MS) throw new ConnectorError("auth_failed", "sign-in refused recently");
		const creds = await this.credentials.get("bluesky");
		if (creds === undefined) throw new ConnectorError("no_credentials");
		const res = await send(
			this.http,
			{
				url: `${BLUESKY_SERVICE}/xrpc/com.atproto.server.createSession`,
				method: "POST",
				headers: { accept: "application/json", "content-type": "application/json" },
				body: JSON.stringify({ identifier: creds.identifier, password: creds.password }),
			},
			signal,
		);
		this.noteLimit(res);
		if (res.status < 200 || res.status >= 300) {
			if (res.status === 400 || res.status === 401) {
				this.loginRefusedAt = this.now();
				throw new ConnectorError("auth_failed", String(res.status));
			}
			throw statusError(res.status);
		}
		return this.keep(res, version);
	}

	private keep(res: GuardedResponse, version: number): string {
		const raw = jsonOf(res);
		const access = isRecord(raw) ? str(raw.accessJwt) : "";
		const refresh = isRecord(raw) ? str(raw.refreshJwt) : "";
		if (access === "" || refresh === "") throw new ConnectorError("bad_response", "no session");
		this.session = { access, refresh, version };
		return access;
	}
}
