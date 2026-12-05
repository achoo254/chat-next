/**
 * The machine's one account session at the shared IdP: one rotating refresh
 * token for every resource (tunnel, Chat, Localman, Knowledge Base), kept in
 * `<config dir>/session.json` sealed with the OS key store (keystore.ts), and
 * short-lived access tokens per resource, sealed beside it.
 *
 * `tunelo login` signs in as the client `tunelo-agent` for every resource
 * at once (a sign-in before the Knowledge Base holds the first three only, one before Hành Trình
 * the first four: each asks `tunelo login` again for the app it lacks). Hành
 * Trình is asked for only when the machine turned it on (`tunelo config
 * hanhtrinh`). A session of the client `tunelo-cli` (taken over from an
 * older install) holds the tunnel only and stays in use until such a sign-in
 * replaces it. The session records the resources its grant holds, and a
 * token is never asked for another one: the IdP answers that with
 * `invalid_target` and burns the refresh token. What a token allows is read
 * from its own `scope` claim (missingScopes), never assumed from a refresh
 * that succeeded: a grant keeps the scopes it was approved with.
 *
 * Every refresh runs under one lock file (`session.lock`) and re-reads the
 * file inside it: replaying a rotated refresh token revokes the whole grant,
 * so two refreshes must never use the same one. The background service does
 * the refreshing; a command refreshes only when the service is not running
 * (it routes everything else through the control socket). Nothing here hands
 * a refresh token to a caller.
 *
 * The IdP ends a grant that goes unused for 30 days, and a tunnel that stays
 * connected asks for no token, so the service renews the grant about once a
 * day (session-renewal.ts) through `renew`, under the same lock. Every
 * successful refresh records when it happened (`renewedAt`), so a process
 * that renewed recently spares the others another rotation.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	IDP_DEFAULTS,
	type IdpEndpoints,
	OAuthResponseError,
	SessionExpiredError,
	type TokenSet,
	discover,
	refreshTokens,
	resourceOfIssuer,
	revokeToken,
	subjectOf,
	withFileLock,
	writePrivateFile,
} from "@tunelo/client";
import type { HanhtrinhAccess } from "../config.ts";
import { KeyStoreUnavailableError, seal, unseal } from "../keystore.ts";

export { SessionExpiredError } from "@tunelo/client";

export const SESSION_FILE = "session.json";

/** The OAuth client of `tunelo login`: one grant for the tunnel, Chat, Localman, the Knowledge Base and Hành Trình. */
export const AGENT_CLIENT_ID = "tunelo-agent";
/** What `tunelo-agent` asks for on every machine; Hành Trình's scopes depend on the machine's level (agentScopeFor). */
const AGENT_BASE_SCOPE =
	"openid offline_access email tunnels:open tunnels:read chat:read chat:write machines:write mock:read mock:write client:read client:write client:send kb:read kb:write";

/** The apps of the one sign-in. */
export const APPS = ["tunnel", "chat", "localman", "hanhtrinh"] as const;
export type AppName = (typeof APPS)[number];

/** Hành Trình's scopes by the machine's level: `ht:money` lets a token read income and salary. */
const HANHTRINH_SCOPES: Record<HanhtrinhAccess, readonly string[]> = {
	off: [],
	// Only the hand-over of security news the machine read: no tool of an AI is served at this level.
	intel: ["ht:intel"],
	// The levels above also hand news over: `add_intel_items` is in no group's allowedTools, so no AI can call it.
	on: ["ht:read", "ht:write", "ht:intel"],
	money: ["ht:read", "ht:write", "ht:money", "ht:intel"],
};

/**
 * Everything `tunelo login` asks for at Hành Trình access `level` (the IdP
 * grants this client no more). Always the full set of the level, never only
 * what a grant lacks: see APP_SCOPES.
 */
export function agentScopeFor(level: HanhtrinhAccess): string {
	return [AGENT_BASE_SCOPE, ...HANHTRINH_SCOPES[level]].join(" ");
}

/** The apps `tunelo login` signs in for at Hành Trình access `level`: Hành Trình only when it is not off. */
export function agentAppsFor(level: HanhtrinhAccess): AppName[] {
	return APPS.filter((app) => app !== "hanhtrinh" || level !== "off");
}

/** The scopes the token of `app` must carry at Hành Trình access `level` (sign-in-check.ts). */
export function requiredScopesFor(app: AppName, level: HanhtrinhAccess): readonly string[] {
	return app === "hanhtrinh" ? HANHTRINH_SCOPES[level] : APP_SCOPES[app];
}

/**
 * The apps of a `tunelo-agent` sign-in from before the session recorded its
 * resources (none had the Knowledge Base): never asked for another one.
 */
const FIRST_AGENT_APPS: readonly AppName[] = ["tunnel", "chat", "localman"];

/**
 * The resource (token `aud`) of each app for the IdP `issuer`:
 * `https://auth.<d>` signs in for `https://tunnel.<d>`, `https://chat.<d>/mcp`,
 * `https://localman.<d>/mcp` and `https://hanhtrinh.<d>/mcp` (the Knowledge Base lives in Chat since
 * 03/12/2026: its old resource `https://kb.<d>/mcp` is no longer asked for). Another issuer (a local or staging IdP)
 * keeps the domain of the default tunnel resource, as resourceOfIssuer does.
 */
export function appResources(issuer: string): Record<AppName, string> {
	const domain = new URL(resourceOfIssuer(issuer)).hostname.replace(/^tunnel\./, "");
	return {
		tunnel: `https://tunnel.${domain}`,
		chat: `https://chat.${domain}/mcp`,
		localman: `https://localman.${domain}/mcp`,
		hanhtrinh: `https://hanhtrinh.${domain}/mcp`,
	};
}

/**
 * The scopes tunelo needs in each app's access token (Hành Trình's at access
 * `on`; requiredScopesFor gives them by level). `tunelo login` always asks
 * for all of agentScopeFor(level): a sign-in that asks only for what is
 * missing gets a grant holding only that, and the IdP revokes the full grant.
 */
export const APP_SCOPES: Record<AppName, readonly string[]> = {
	tunnel: ["tunnels:open", "tunnels:read"],
	// The Knowledge Base lives in Chat: the agent's Chat tokens carry its scopes.
	chat: ["chat:read", "chat:write", "machines:write", "kb:read", "kb:write"],
	localman: ["mock:read", "mock:write", "client:read", "client:write", "client:send"],
	hanhtrinh: ["ht:read", "ht:write"],
};

/** How messages name each app. */
const APP_LABELS: Record<AppName, string> = {
	tunnel: "the tunnel",
	chat: "Chat and its Knowledge Base",
	localman: "Localman",
	hanhtrinh: "Hành Trình",
};

/**
 * The scopes in the `scope` claim of an access token. Read, not verified:
 * the token came from the IdP over TLS, and the resource server checks it.
 * A token that is no JWT, or has no `scope`, holds none that tunelo can see.
 */
export function tokenScopes(accessToken: string): string[] {
	const payload = accessToken.split(".")[1];
	if (!payload) return [];
	try {
		const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
		const scope = isRecord(claims) ? text(claims.scope) : undefined;
		return scope ? scope.split(" ").filter((s) => s.length > 0) : [];
	} catch {
		return [];
	}
}

/** `required` scopes that `accessToken` does not carry, in their order. */
export function scopesMissingFrom(accessToken: string, required: readonly string[]): string[] {
	const held = new Set(tokenScopes(accessToken));
	return required.filter((scope) => !held.has(scope));
}

/** The app's token lacks scopes even after a refresh: only a new `tunelo login` grants them. */
export class InsufficientScopeError extends Error {
	constructor(
		readonly app: AppName,
		readonly missing: readonly string[],
	) {
		super(`${describeMissingScopes(app, missing)}. Run \`tunelo login\`: it asks again for everything tunelo needs.`);
		this.name = "InsufficientScopeError";
	}
}

/** "This machine's sign-in lacks for Chat: kb:read kb:write". */
export function describeMissingScopes(app: AppName, missing: readonly string[]): string {
	return `This machine's sign-in lacks for ${APP_LABELS[app]}: ${missing.join(" ")}`;
}

/** The grant of this session does not hold the resource: `tunelo login` signs in for it. */
export class ResourceNotGrantedError extends Error {
	constructor(readonly resource: string) {
		super(`This machine's sign-in does not cover ${resource}. Run \`tunelo login\`.`);
		this.name = "ResourceNotGrantedError";
	}
}
const LOCK_FILE = "session.lock";
/** Refresh this long before `exp` so a token never expires mid-handshake. */
const EXPIRY_MARGIN_MS = 60_000;
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000];
const EXPIRED_MESSAGE = "Your sign-in has expired. Run `tunelo login` again.";
/** `tunelo login` signs in again by itself when the stored session does not open. */
const UNREADABLE_MESSAGE =
	"The sign-in on this machine cannot be opened with this user's key store. Run `tunelo login` to sign in again.";
/** The grant died after another process saved a session: that one may look fine, so ask for a fresh one. */
const REPLACED_MESSAGE = "Your sign-in has expired. Run `tunelo login --force`.";

/** What callers may know about the session: never a token. */
export interface SessionInfo {
	issuer: string;
	/** Account id (`sub`). */
	sub: string;
	/** The account's email from the ID token; absent for sign-ins made before it was asked for. */
	email?: string;
	/** OAuth client the grant belongs to. */
	clientId: string;
}

/** How the terminal names the signed-in account: its email, else its id. */
export function accountLabel(info: { sub: string; email?: string | undefined }): string {
	return info.email ?? info.sub;
}

/** The `email` claim of an ID token, or undefined. The token came straight from the IdP, so it is read, not verified. */
function emailOf(idToken: string | null): string | undefined {
	const payload = idToken?.split(".")[1];
	if (!payload) return undefined;
	try {
		const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
		return isRecord(claims) ? text(claims.email) : undefined;
	} catch {
		return undefined;
	}
}

interface SealedToken {
	token: string;
	/** Epoch ms. */
	expiresAt: number;
}

interface SessionFile extends SessionInfo {
	version: 1;
	/** New on every sign-in; tells processes their cached tokens are stale. */
	generation: string;
	refreshToken: string;
	/** The resources the grant holds; a refresh asks for one of them only. */
	resources: string[];
	access: Record<string, SealedToken>;
	/** Epoch ms of the last successful refresh or sign-in; absent in older files. */
	renewedAt?: number;
}

/** What `renew` did: refreshed the grant now, or found it renewed within the window. */
export interface RenewResult {
	renewed: boolean;
	/** Epoch ms of the last renewal. */
	renewedAt: number;
}

/** A session of an older tunelo or of the Tunelo CLI 1.x, stored in plain text. */
export interface PlainSession {
	issuer: string;
	sub: string;
	refreshToken: string;
	accessToken?: string | undefined;
	accessTokenExpiresAt?: number | undefined;
}

export interface SessionDeps {
	discover?: (issuer: string) => Promise<IdpEndpoints>;
	refresh?: (
		endpoints: IdpEndpoints,
		refreshToken: string,
		resource: string,
		clientId: string,
	) => Promise<TokenSet>;
	revoke?: (
		endpoints: IdpEndpoints,
		refreshToken: string,
		clientId: string,
	) => Promise<void>;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseAccess(value: unknown): Record<string, SealedToken> {
	const access: Record<string, SealedToken> = {};
	if (!isRecord(value)) return access;
	for (const [resource, entry] of Object.entries(value)) {
		if (!isRecord(entry)) continue;
		const token = text(entry.token);
		if (token && typeof entry.expiresAt === "number") {
			access[resource] = { token, expiresAt: entry.expiresAt };
		}
	}
	return access;
}

/** The session file, or undefined when missing, unreadable or incomplete. */
function readSession(dir: string): SessionFile | undefined {
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(join(dir, SESSION_FILE), "utf8"));
	} catch {
		return undefined;
	}
	if (!isRecord(raw) || raw.version !== 1) return undefined;
	const issuer = text(raw.issuer);
	const sub = text(raw.sub);
	const clientId = text(raw.clientId);
	const generation = text(raw.generation);
	const refreshToken = text(raw.refreshToken);
	if (!issuer || !sub || !clientId || !generation || !refreshToken) {
		return undefined;
	}
	const session: SessionFile = {
		version: 1,
		issuer,
		sub,
		clientId,
		generation,
		refreshToken,
		resources: parseResources(raw.resources, issuer, clientId),
		access: parseAccess(raw.access),
	};
	const email = text(raw.email);
	if (email) session.email = email;
	if (typeof raw.renewedAt === "number" && Number.isFinite(raw.renewedAt)) {
		session.renewedAt = raw.renewedAt;
	}
	return session;
}

/** The stored resources; a file written before they were recorded holds what its client always gets. */
function parseResources(value: unknown, issuer: string, clientId: string): string[] {
	if (Array.isArray(value)) {
		const list = value.filter((r): r is string => typeof r === "string" && r.length > 0);
		if (list.length > 0) return list;
	}
	if (clientId !== AGENT_CLIENT_ID) return [resourceOfIssuer(issuer)];
	const resources = appResources(issuer);
	return FIRST_AGENT_APPS.map((app) => resources[app]);
}

function writeSession(dir: string, session: SessionFile): void {
	writePrivateFile(
		join(dir, SESSION_FILE),
		`${JSON.stringify(session, null, 2)}\n`,
	);
}

/** Answers meaning the grant is gone; anything else is worth another try. */
const DEAD_GRANT_ERRORS = new Set([
	"invalid_grant",
	"invalid_client",
	"unauthorized_client",
]);

function isDeadGrant(err: unknown): boolean {
	return err instanceof OAuthResponseError && DEAD_GRANT_ERRORS.has(err.error);
}

/**
 * The resource a renewal refreshes: the tunnel, which every grant of this
 * machine holds, or else the first one the grant records (a refresh must
 * name a resource the grant holds).
 */
function renewalResource(session: SessionFile): string {
	const tunnel = appResources(session.issuer).tunnel;
	if (session.resources.includes(tunnel)) return tunnel;
	const first = session.resources[0];
	if (first === undefined) throw new SessionExpiredError(EXPIRED_MESSAGE);
	return first;
}

type Attempt = { token: string } | { retry: unknown };

export class IdentitySession {
	/** Access tokens this process opened, by `<generation> <resource>`. */
	private readonly cache = new Map<string, SealedToken>();
	private readonly deps: Required<SessionDeps>;

	constructor(
		readonly dir: string,
		deps: SessionDeps = {},
	) {
		this.deps = {
			discover: deps.discover ?? discover,
			refresh: deps.refresh ?? refreshTokens,
			revoke: deps.revoke ?? revokeToken,
			sleep:
				deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms))),
			now: deps.now ?? Date.now,
		};
	}

	private get lockPath(): string {
		return join(this.dir, LOCK_FILE);
	}

	/** Who is signed in, or undefined. Reads no secret. */
	info(): SessionInfo | undefined {
		const session = readSession(this.dir);
		if (!session) return undefined;
		const { issuer, sub, email, clientId } = session;
		return email ? { issuer, sub, email, clientId } : { issuer, sub, clientId };
	}

	/**
	 * The stored sign-in's generation, or undefined: it changes with every new
	 * sign-in (a new grant), never with a refresh. Not a secret.
	 */
	generation(): string | undefined {
		return readSession(this.dir)?.generation;
	}

	/** When the grant was last renewed (epoch ms), or undefined. Reads no secret. */
	lastRenewedAt(): number | undefined {
		return readSession(this.dir)?.renewedAt;
	}

	/** Whether the stored session's grant holds `app` (no network, no secret). */
	covers(app: AppName): boolean {
		const session = readSession(this.dir);
		return session !== undefined && session.resources.includes(appResources(session.issuer)[app]);
	}

	/**
	 * An access token of `app` (tunnel, Chat or Localman). Throws
	 * `SessionExpiredError` without a session and `ResourceNotGrantedError`
	 * when the sign-in does not cover the app (a session of the old
	 * `tunelo-cli` client holds the tunnel only).
	 */
	async getAppToken(app: AppName): Promise<string> {
		const info = this.info();
		if (!info) throw new SessionExpiredError(EXPIRED_MESSAGE);
		return this.getAccessToken(appResources(info.issuer)[app]);
	}

	/**
	 * The `required` scopes the access token of `app` does not carry. A token
	 * that lacks some is dropped and refreshed once first: it may predate the
	 * grant's current scopes. What the token says counts, never that a refresh
	 * succeeded (the IdP may answer a refresh with fewer scopes). Throws as
	 * getAppToken does.
	 */
	async missingScopes(app: AppName, required: readonly string[] = APP_SCOPES[app]): Promise<string[]> {
		const info = this.info();
		if (!info) throw new SessionExpiredError(EXPIRED_MESSAGE);
		const resource = appResources(info.issuer)[app];
		const token = await this.getAccessToken(resource);
		if (scopesMissingFrom(token, required).length === 0) return [];
		await this.forgetAccessToken(resource, token);
		return scopesMissingFrom(await this.getAccessToken(resource), required);
	}

	/** Throws `InsufficientScopeError` naming what the token of `app` lacks (see missingScopes). */
	async requireScopes(app: AppName, required: readonly string[] = APP_SCOPES[app]): Promise<void> {
		const missing = await this.missingScopes(app, required);
		if (missing.length > 0) throw new InsufficientScopeError(app, missing);
	}

	/**
	 * An access token for `resource` (its `aud`), refreshed when about to
	 * expire. Throws `SessionExpiredError` when there is no session or the
	 * grant is gone, and `ResourceNotGrantedError`, before any request, for a
	 * resource the grant does not hold.
	 */
	async getAccessToken(resource: string): Promise<string> {
		const session = readSession(this.dir);
		if (!session) throw new SessionExpiredError(EXPIRED_MESSAGE);
		if (!session.resources.includes(resource)) throw new ResourceNotGrantedError(resource);
		const ready = await this.validToken(session, resource);
		if (ready) return ready;
		// Back off outside the lock, so other processes are not kept waiting.
		for (let attempt = 0; ; attempt++) {
			const outcome = await withFileLock(this.lockPath, () =>
				this.refreshLocked(resource),
			);
			if ("token" in outcome) return outcome.token;
			const delay = RETRY_DELAYS_MS[attempt];
			if (delay === undefined) throw outcome.retry;
			await this.deps.sleep(delay);
		}
	}

	/**
	 * Forgets `token` as the access token of `resource` (its server refused
	 * it before it expired), so the next getAccessToken refreshes. A token
	 * another process already replaced stays.
	 */
	async forgetAccessToken(resource: string, token: string): Promise<void> {
		for (const [key, cached] of this.cache) {
			if (key.endsWith(` ${resource}`) && cached.token === token) this.cache.delete(key);
		}
		await withFileLock(this.lockPath, async () => {
			const session = readSession(this.dir);
			const stored = session?.access[resource];
			if (!session || !stored) return;
			const current = await unseal(this.dir, stored.token).catch(() => null);
			if (current !== token) return;
			const { [resource]: _dropped, ...access } = session.access;
			writeSession(this.dir, { ...session, access });
		});
	}

	/** A cached or stored access token that is still good, if any. */
	private async validToken(
		session: SessionFile,
		resource: string,
	): Promise<string | null> {
		const now = this.deps.now();
		const key = `${session.generation} ${resource}`;
		const cached = this.cache.get(key);
		if (cached && cached.expiresAt - EXPIRY_MARGIN_MS > now) return cached.token;
		const stored = session.access[resource];
		if (!stored || stored.expiresAt - EXPIRY_MARGIN_MS <= now) return null;
		try {
			const token = await unseal(this.dir, stored.token);
			this.cache.set(key, { token, expiresAt: stored.expiresAt });
			return token;
		} catch {
			// Unreadable: the refresh below replaces it (or says why it cannot).
			return null;
		}
	}

	/**
	 * The refresh token in clear. A key store that cannot be read right now
	 * (Keychain locked) is a passing error, kept as is; a token that does not
	 * open with this user's key means signing in again.
	 */
	private async openRefreshToken(session: SessionFile): Promise<string> {
		try {
			return await unseal(this.dir, session.refreshToken);
		} catch (err) {
			if (err instanceof KeyStoreUnavailableError) throw err;
			throw new SessionExpiredError(UNREADABLE_MESSAGE);
		}
	}

	/**
	 * True when a session is stored and its refresh token opens. Rejects
	 * when the key store cannot be read now, which says nothing either way.
	 */
	async isUsable(): Promise<boolean> {
		const session = readSession(this.dir);
		if (!session) return false;
		try {
			await this.openRefreshToken(session);
			return true;
		} catch (err) {
			if (err instanceof SessionExpiredError) return false;
			throw err;
		}
	}

	/**
	 * Refreshes the grant even when its access tokens are still good, so the
	 * IdP sees it used, unless it was renewed less than `recentMs` ago (by
	 * this or another process). One attempt: the caller schedules the next.
	 * Throws `SessionExpiredError` when there is no session or the grant is
	 * gone, and the refresh error otherwise.
	 */
	async renew(recentMs: number): Promise<RenewResult> {
		return withFileLock(this.lockPath, async () => {
			// Read inside the lock: another process may have just renewed.
			const session = readSession(this.dir);
			if (!session) throw new SessionExpiredError(EXPIRED_MESSAGE);
			if (session.renewedAt !== undefined) {
				const age = this.deps.now() - session.renewedAt;
				// A mark in the future (the clock went back) says nothing: renew.
				if (age >= 0 && age < recentMs) {
					return { renewed: false, renewedAt: session.renewedAt };
				}
			}
			const outcome = await this.refreshLocked(renewalResource(session), true);
			if ("retry" in outcome) throw outcome.retry;
			return {
				renewed: true,
				renewedAt: readSession(this.dir)?.renewedAt ?? this.deps.now(),
			};
		});
	}

	/**
	 * Holds the lock. Re-reads the file: another process may have refreshed
	 * while this one waited. On `invalid_grant` the file is read once more and
	 * a refresh token another writer saved meanwhile is tried once; otherwise
	 * the grant is gone and the session is removed. `force` refreshes even
	 * when a good access token is stored (a renewal).
	 */
	private async refreshLocked(resource: string, force = false): Promise<Attempt> {
		let session = readSession(this.dir);
		if (!session) throw new SessionExpiredError(EXPIRED_MESSAGE);
		// Another process may have replaced the session meanwhile.
		if (!session.resources.includes(resource)) throw new ResourceNotGrantedError(resource);
		const ready = force ? null : await this.validToken(session, resource);
		if (ready) return { token: ready };
		for (let retried = false; ; retried = true) {
			try {
				// Open the token first: no network call for a session that cannot be used.
				const refreshToken = await this.openRefreshToken(session);
				const endpoints = await this.deps.discover(session.issuer);
				const tokens = await this.deps.refresh(
					endpoints,
					refreshToken,
					resource,
					session.clientId,
				);
				return { token: await this.store(session, tokens, resource) };
			} catch (err) {
				if (!isDeadGrant(err)) {
					if (err instanceof SessionExpiredError) throw err;
					return { retry: err };
				}
				const again = readSession(this.dir);
				const changed =
					again !== undefined && again.refreshToken !== session.refreshToken;
				if (changed && !retried && again.resources.includes(resource)) {
					session = again;
					continue;
				}
				if (!changed) rmSync(join(this.dir, SESSION_FILE), { force: true });
				throw new SessionExpiredError(changed ? REPLACED_MESSAGE : EXPIRED_MESSAGE);
			}
		}
	}

	/** Saves a refresh answer (rotated refresh token first) and returns its access token. */
	private async store(
		session: SessionFile,
		tokens: TokenSet,
		resource: string,
	): Promise<string> {
		const now = this.deps.now();
		const access: Record<string, SealedToken> = {};
		for (const [name, entry] of Object.entries(session.access)) {
			if (name !== resource && entry.expiresAt > now) access[name] = entry;
		}
		const expiresAt = now + tokens.expiresIn * 1000;
		access[resource] = {
			token: await seal(this.dir, tokens.accessToken),
			expiresAt,
		};
		writeSession(this.dir, {
			...session,
			refreshToken: tokens.refreshToken
				? await seal(this.dir, tokens.refreshToken)
				: session.refreshToken,
			access,
			renewedAt: now,
		});
		this.cache.set(`${session.generation} ${resource}`, {
			token: tokens.accessToken,
			expiresAt,
		});
		return tokens.accessToken;
	}

	/**
	 * Saves the tokens of a new device sign-in in place of the current
	 * session, then revokes the grant that session held. `tokens` are those
	 * of `resource`; `resources` lists every resource the sign-in asked for.
	 * Resolves with the new session, and the revocation error if that failed.
	 */
	async replace(
		issuer: string,
		tokens: TokenSet,
		resource: string,
		clientId: string = IDP_DEFAULTS.clientId,
		resources: readonly string[] = [resource],
	): Promise<{ info: SessionInfo; revokeError?: Error }> {
		const sub = subjectOf(tokens.idToken) ?? subjectOf(tokens.accessToken);
		if (!tokens.refreshToken || !sub) {
			throw new Error("The identity provider returned no refresh token");
		}
		const refreshToken = tokens.refreshToken;
		const email = emailOf(tokens.idToken);
		const previous = await withFileLock(this.lockPath, async () => {
			const old = readSession(this.dir);
			const now = this.deps.now();
			const fresh: SessionFile = {
				version: 1,
				issuer,
				sub,
				...(email ? { email } : {}),
				clientId,
				generation: randomUUID(),
				refreshToken: await seal(this.dir, refreshToken),
				resources: [...new Set([resource, ...resources])],
				access: {
					[resource]: {
						token: await seal(this.dir, tokens.accessToken),
						expiresAt: now + tokens.expiresIn * 1000,
					},
				},
				// A new grant counts as used now.
				renewedAt: now,
			};
			writeSession(this.dir, fresh);
			return old;
		});
		const info: SessionInfo = email ? { issuer, sub, email, clientId } : { issuer, sub, clientId };
		if (!previous) return { info };
		const revokeError = await this.revokeGrant(previous);
		return revokeError ? { info, revokeError } : { info };
	}

	/**
	 * Takes over a plain-text session of an older tunelo or of the CLI 1.x
	 * when this machine has none yet. Returns false when one existed.
	 */
	async adopt(plain: PlainSession, resource: string): Promise<boolean> {
		return withFileLock(this.lockPath, async () => {
			if (readSession(this.dir)) return false;
			const access: Record<string, SealedToken> = {};
			if (plain.accessToken && plain.accessTokenExpiresAt) {
				access[resource] = {
					token: await seal(this.dir, plain.accessToken),
					expiresAt: plain.accessTokenExpiresAt,
				};
			}
			writeSession(this.dir, {
				version: 1,
				issuer: plain.issuer,
				sub: plain.sub,
				clientId: IDP_DEFAULTS.clientId,
				generation: randomUUID(),
				refreshToken: await seal(this.dir, plain.refreshToken),
				resources: [resource],
				access,
			});
			return true;
		});
	}

	/**
	 * Revokes the grant at the IdP and forgets the session. Resolves with the
	 * issuer and the revocation error (the session is removed either way), or
	 * null when nobody was signed in.
	 */
	async signOut(): Promise<{ issuer: string; revokeError?: Error } | null> {
		const previous = await withFileLock(this.lockPath, async () => {
			const old = readSession(this.dir);
			rmSync(join(this.dir, SESSION_FILE), { force: true });
			return old;
		});
		if (!previous) return null;
		const revokeError = await this.revokeGrant(previous);
		return revokeError
			? { issuer: previous.issuer, revokeError }
			: { issuer: previous.issuer };
	}

	private async revokeGrant(session: SessionFile): Promise<Error | undefined> {
		try {
			const refreshToken = await this.openRefreshToken(session);
			await this.deps.revoke(
				await this.deps.discover(session.issuer),
				refreshToken,
				session.clientId,
			);
			return undefined;
		} catch (err) {
			return err instanceof Error ? err : new Error(String(err));
		}
	}
}

const sessions = new Map<string, IdentitySession>();

/** The session of a config folder, shared by everything in this process. */
export function identitySession(dir: string): IdentitySession {
	let session = sessions.get(dir);
	if (!session) {
		session = new IdentitySession(dir);
		sessions.set(dir, session);
	}
	return session;
}
