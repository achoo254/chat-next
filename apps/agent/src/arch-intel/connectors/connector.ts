/**
 * What every connector of the open networks (RSS and Atom feeds, Hacker News,
 * GitHub releases, Bluesky, Reddit) gives the Architecture reader: one poll of
 * a source returns its posts and the position after them. A connector reads
 * and parses only: whether a post is new, worth asking Jev about or kept is
 * the reader's call (arch-reader.ts), so the scout samples a candidate through
 * the very same poll.
 *
 * Every request goes through arch-fetch.ts's guard (ArchHttp): the public
 * internet only, a few seconds and a few MB at most. Texts are strangers'
 * data and are only ever read, never followed.
 */
import { type ArchHttp, FetchRefused, type GuardedRequest, type GuardedResponse } from "../arch-fetch.ts";
import type { ArchSourceKind } from "../arch-remote.ts";
import { cleanText, cut } from "../arch-text.ts";

/** Longest text of a post carried further. */
export const POST_TEXT_MAX = 4_000;
/** Longest title of a post. */
export const POST_TITLE_MAX = 300;
/** The User-Agent of every connector request: what the client is, never who runs it. */
export const CONNECTOR_USER_AGENT = "tunelo-architecture-reader/1.0";

/** One post of a source. */
export interface ConnectorPost {
	/** Stable within the source (a feed entry's id or link, a story or post id, a release id). */
	id: string;
	/** The page the post links to or is (an article, a story, a release); undefined for a post without one. */
	url?: string;
	title?: string;
	text: string;
	/** Unix ms; 0 when unknown. */
	publishedAt: number;
	/** Points, likes, comments… as the network counts them (0 when it has none). */
	socialScore: number;
	/** The source's own writing, not a repost of someone else's (the scout's original ratio). */
	original: boolean;
	/** Other pages the post is at (a Reddit post's permalink when its url is the article it shares). */
	links?: string[];
	/** Who wrote it when it is another source of the same kind than the one read (a repost's author). */
	author?: { kind: ArchSourceKind; ref: string };
}

export interface PollResult {
	/** Newest first or in any order: the reader sorts them. */
	posts: ConnectorPost[];
	/** The position after these posts; the one given when nothing moved it. */
	cursor: string | undefined;
}

/** How a poll reads. */
export interface PollOptions {
	/**
	 * A sample for the scout or the Advisor: the whole of what the network lists, never a conditional request, and
	 * nothing remembered for the reader's next poll.
	 */
	sample?: boolean;
}

/** The source a poll reads: its ref as Chat normalised it (arch-ref.ts for candidates). */
export interface PollTarget {
	ref: string;
}

export interface Connector {
	readonly kind: ArchSourceKind;
	/** Credentials needed and missing: the source is not polled and says no_credentials. */
	missingCredentials(): boolean;
	/** Until when (Unix ms) the network asked to be left alone; 0 when it did not. */
	limitedUntil(): number;
	poll(target: PollTarget, cursor: string | undefined, signal: AbortSignal, opts?: PollOptions): Promise<PollResult>;
	/** The reader handled every post of the last poll of `target`: what that poll learnt (a feed's ETag) may be used next time. */
	commit?(target: PollTarget): void;
}

/** Why a poll gave nothing: a short code the reader reports as the source's error (lower-case letters and _). */
export type ConnectorFailure = "no_credentials" | "auth_failed" | "rate_limited" | "http_status" | "not_found" | "bad_response" | "fetch_failed" | "blocked_address" | "bad_ref";

export class ConnectorError extends Error {
	constructor(
		readonly code: ConnectorFailure,
		detail = "",
	) {
		// Never the answer's body: it may carry a token.
		super(detail === "" ? `connector: ${code}` : `connector: ${code} (${detail})`);
		this.name = "ConnectorError";
	}
}

/** Sends a request through the guard; a refusal becomes a ConnectorError (blocked_address kept apart). */
export async function send(http: ArchHttp, req: GuardedRequest, signal: AbortSignal): Promise<GuardedResponse> {
	try {
		return await http({ ...req, headers: { "user-agent": CONNECTOR_USER_AGENT, ...req.headers } }, { signal });
	} catch (err) {
		if (err instanceof FetchRefused) throw new ConnectorError(err.code === "blocked_address" ? "blocked_address" : "fetch_failed", err.code);
		throw err;
	}
}

/** A JSON answer's body; bad_response when it is not JSON. */
export function jsonOf(res: GuardedResponse): unknown {
	try {
		return JSON.parse(res.body) as unknown;
	} catch {
		throw new ConnectorError("bad_response", "not JSON");
	}
}

/** The error of a status other than 2xx (401 and 403 auth_failed, 404 not_found, 429 rate_limited). */
export function statusError(status: number): ConnectorError {
	if (status === 429) return new ConnectorError("rate_limited", String(status));
	if (status === 401 || status === 403) return new ConnectorError("auth_failed", String(status));
	if (status === 404 || status === 410) return new ConnectorError("not_found", String(status));
	return new ConnectorError("http_status", String(status));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

export function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** A stranger's text as a post carries it: cleaned and cut. */
export function postText(text: string, max = POST_TEXT_MAX): string {
	return cut(cleanText(text), max);
}

/** A title on one line, cut. */
export function postTitle(text: string): string {
	return cut(cleanText(text).replace(/\s+/g, " ").trim(), POST_TITLE_MAX);
}

/** A time as Unix ms from RFC 3339 / RFC 822 text; 0 when unreadable. */
export function timeOf(value: string): number {
	const t = Date.parse(value.trim());
	return Number.isNaN(t) ? 0 : t;
}

/** An ISO cursor's time; undefined when it is none. */
export function isoCursor(cursor: string | undefined): number | undefined {
	if (cursor === undefined) return undefined;
	const t = Date.parse(cursor);
	return Number.isNaN(t) ? undefined : t;
}

/** How far past the machine's clock a post's date may move a cursor (a feed dated in the future does not hide the posts after it). */
export const FUTURE_SLACK_MS = 60 * 60_000;

/** A post's time as a cursor may take it: never past now + FUTURE_SLACK_MS. */
export function cursorTime(publishedAt: number, now: number): number {
	return Math.min(publishedAt, now + FUTURE_SLACK_MS);
}

/** The newest time of `posts` (capped by cursorTime) as an ISO cursor, or `cursor` when none is newer. */
export function newestIso(posts: readonly ConnectorPost[], cursor: string | undefined, now: number): string | undefined {
	const from = isoCursor(cursor) ?? 0;
	const newest = Math.max(from, ...posts.map((p) => cursorTime(p.publishedAt, now)));
	return newest > from ? new Date(newest).toISOString() : cursor;
}

/** Seconds (epoch or relative) of a rate-limit header as Unix ms; undefined when absent. */
export function resetAt(value: string | undefined, now: number, relative: boolean): number | undefined {
	if (value === undefined) return undefined;
	const n = Number(value);
	if (!Number.isFinite(n) || n < 0) return undefined;
	return relative ? now + Math.ceil(n * 1000) : n * 1000;
}
