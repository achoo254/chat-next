import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type IdpEndpoints,
	OAuthResponseError,
	type TokenSet,
} from "@tunelo/client";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	AGENT_CLIENT_ID,
	APP_SCOPES,
	IdentitySession,
	InsufficientScopeError,
	ResourceNotGrantedError,
	SESSION_FILE,
	type SessionDeps,
	SessionExpiredError,
	accountLabel,
	agentAppsFor,
	agentScopeFor,
	appResources,
	requiredScopesFor,
	scopesMissingFrom,
	tokenScopes,
} from "../../src/identity/session.ts";
import { seal } from "../../src/keystore.ts";
import { fakeJwt } from "../support/fake-idp.ts";

const endpoints: IdpEndpoints = {
	deviceAuthorization: "https://idp/device/auth",
	token: "https://idp/token",
	revocation: "https://idp/revoke",
};
const NOW = 1_800_000_000_000;
const TUNNEL = "https://tunnel.example";
const CHAT = "https://chat.example/mcp";

let dir = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "tunelo-session-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function rotatingRefresh() {
	const used: { refreshToken: string; resource: string; clientId: string }[] = [];
	let n = 1;
	return {
		used,
		refresh: async (
			_e: IdpEndpoints,
			refreshToken: string,
			resource: string,
			clientId: string,
		): Promise<TokenSet> => {
			used.push({ refreshToken, resource, clientId });
			n++;
			return {
				accessToken: fakeJwt("acc_alice"),
				refreshToken: `rt-${n}`,
				idToken: null,
				expiresIn: 900,
			};
		},
	};
}

function deps(refresh: NonNullable<SessionDeps["refresh"]>, extra: SessionDeps = {}): SessionDeps {
	return {
		discover: async () => endpoints,
		refresh,
		sleep: async () => {},
		now: () => NOW,
		...extra,
	};
}

/** Signs in as acc_alice with refresh token rt-1 and an access token expiring at `expiresAt`. */
async function signedIn(session: IdentitySession, expiresAt: number): Promise<void> {
	await session.adopt(
		{
			issuer: "https://idp",
			sub: "acc_alice",
			refreshToken: "rt-1",
			accessToken: "at-old",
			accessTokenExpiresAt: expiresAt,
		},
		TUNNEL,
	);
}

/** Signs in as tunelo-agent for the tunnel and Chat, with an access token of the tunnel expiring at `expiresAt`. */
async function signedInAgent(session: IdentitySession, expiresAt: number): Promise<void> {
	await session.replace(
		"https://idp",
		{ accessToken: "at-old", refreshToken: "rt-1", idToken: fakeJwt("acc_alice"), expiresIn: (expiresAt - NOW) / 1000 },
		TUNNEL,
		AGENT_CLIENT_ID,
		[TUNNEL, CHAT],
	);
}

function sessionText(): string {
	return readFileSync(join(dir, SESSION_FILE), "utf8");
}

const posixModes = process.platform === "win32" ? test.skip : test;

describe("identity session", () => {
	test("keeps no token in plain text on disk", async () => {
		const fake = rotatingRefresh();
		const session = new IdentitySession(dir, deps(fake.refresh));
		await signedIn(session, NOW - 1);
		const token = await session.getAccessToken(TUNNEL);
		for (const name of readdirSync(dir)) {
			const text = readFileSync(join(dir, name), "utf8");
			for (const secret of ["rt-1", "rt-2", "at-old", token]) {
				expect(text, name).not.toContain(secret);
			}
		}
		expect(session.info()).toEqual({ issuer: "https://idp", sub: "acc_alice", clientId: "tunelo-cli" });
		expect(JSON.parse(sessionText()).refreshToken).toMatch(/^v1\./);
	});

	posixModes("writes the session owner-only", async () => {
		const session = new IdentitySession(dir, deps(rotatingRefresh().refresh));
		await signedIn(session, NOW + 600_000);
		expect(statSync(join(dir, SESSION_FILE)).mode & 0o777).toBe(0o600);
	});

	test("forgetting a refused access token refreshes it, but never drops a newer one", async () => {
		const fake = rotatingRefresh();
		const session = new IdentitySession(dir, deps(fake.refresh));
		await signedIn(session, NOW + 10 * 60_000);
		await session.forgetAccessToken(TUNNEL, "at-other");
		expect(await session.getAccessToken(TUNNEL)).toBe("at-old");
		expect(fake.used).toEqual([]);
		await session.forgetAccessToken(TUNNEL, "at-old");
		const fresh = await session.getAccessToken(TUNNEL);
		expect(fresh).not.toBe("at-old");
		expect(fake.used).toHaveLength(1);
		// A second caller still holding the refused token forgets nothing more.
		await session.forgetAccessToken(TUNNEL, "at-old");
		expect(await session.getAccessToken(TUNNEL)).toBe(fresh);
		expect(fake.used).toHaveLength(1);
	});

	test("a token that is still valid is used as is", async () => {
		const fake = rotatingRefresh();
		const session = new IdentitySession(dir, deps(fake.refresh));
		await signedIn(session, NOW + 10 * 60_000);
		expect(await session.getAccessToken(TUNNEL)).toBe("at-old");
		expect(fake.used).toEqual([]);
	});

	test("an expiring token is refreshed for its resource and the rotated refresh token saved", async () => {
		const fake = rotatingRefresh();
		const session = new IdentitySession(dir, deps(fake.refresh));
		await signedInAgent(session, NOW + 30_000);
		const token = await session.getAccessToken(TUNNEL);
		expect(token).not.toBe("at-old");
		expect(fake.used).toEqual([{ refreshToken: "rt-1", resource: TUNNEL, clientId: AGENT_CLIENT_ID }]);
		// A second process reads the rotated token from disk and needs no refresh.
		const other = new IdentitySession(dir, deps(fake.refresh));
		expect(await other.getAccessToken(TUNNEL)).toBe(token);
		await other.getAccessToken(CHAT);
		expect(fake.used.map((u) => u.refreshToken)).toEqual(["rt-1", "rt-2"]);
		expect(fake.used[1]?.resource).toBe(CHAT);
	});

	test("concurrent callers rotate the refresh token only once", async () => {
		const fake = rotatingRefresh();
		const session = new IdentitySession(dir, deps(fake.refresh));
		await signedIn(session, NOW - 1);
		const others = [new IdentitySession(dir, deps(fake.refresh)), new IdentitySession(dir, deps(fake.refresh))];
		const tokens = await Promise.all([session, ...others].map((s) => s.getAccessToken(TUNNEL)));
		expect(fake.used.map((u) => u.refreshToken)).toEqual(["rt-1"]);
		expect(new Set(tokens).size).toBe(1);
	});

	test("on invalid_grant, a refresh token another writer saved meanwhile is read and tried once", async () => {
		const fake = rotatingRefresh();
		const session = new IdentitySession(dir, deps(fake.refresh));
		await signedIn(session, NOW - 1);
		let first = true;
		const refresh: NonNullable<SessionDeps["refresh"]> = async (e, rt, resource, clientId) => {
			if (first) {
				first = false;
				// A writer that skipped the lock rotated the token after this process read the file.
				const file = JSON.parse(sessionText()) as Record<string, unknown>;
				file.refreshToken = await seal(dir, "rt-from-other");
				writeFileSync(join(dir, SESSION_FILE), JSON.stringify(file));
				throw new OAuthResponseError("invalid_grant", 400);
			}
			return fake.refresh(e, rt, resource, clientId);
		};
		const retried = new IdentitySession(dir, deps(refresh));
		expect(await retried.getAccessToken(TUNNEL)).toBeTruthy();
		expect(fake.used.map((u) => u.refreshToken)).toEqual(["rt-from-other"]);
	});

	test("invalid_grant with no newer refresh token ends the session", async () => {
		const session = new IdentitySession(
			dir,
			deps(async () => {
				throw new OAuthResponseError("invalid_grant", 400);
			}),
		);
		await signedIn(session, NOW - 1);
		await expect(session.getAccessToken(TUNNEL)).rejects.toBeInstanceOf(SessionExpiredError);
		expect(session.info()).toBeUndefined();
	});

	test("a rate-limited refresh keeps the session and retries", async () => {
		const fake = rotatingRefresh();
		let calls = 0;
		const session = new IdentitySession(
			dir,
			deps(async (e, rt, resource, clientId) => {
				if (++calls === 1) throw new OAuthResponseError("too_many_requests", 429);
				return fake.refresh(e, rt, resource, clientId);
			}),
		);
		await signedIn(session, NOW - 1);
		await session.getAccessToken(TUNNEL);
		expect(fake.used.map((u) => u.refreshToken)).toEqual(["rt-1"]);
		expect(session.info()?.sub).toBe("acc_alice");
	});

	test("network failures are retried with backoff", async () => {
		const fake = rotatingRefresh();
		let calls = 0;
		const waits: number[] = [];
		const session = new IdentitySession(
			dir,
			deps(
				async (e, rt, resource, clientId) => {
					if (++calls < 3) throw new TypeError("fetch failed");
					return fake.refresh(e, rt, resource, clientId);
				},
				{ sleep: async (ms) => void waits.push(ms) },
			),
		);
		await signedIn(session, NOW - 1);
		await session.getAccessToken(TUNNEL);
		expect(waits).toEqual([1000, 2000]);
	});

	test("no session means sign in first", async () => {
		await expect(new IdentitySession(dir).getAccessToken(TUNNEL)).rejects.toBeInstanceOf(SessionExpiredError);
	});

	test("a sealed refresh token that does not open (changed, other key) asks to sign in again", async () => {
		const fake = rotatingRefresh();
		const session = new IdentitySession(dir, deps(fake.refresh));
		await signedIn(session, NOW - 1);
		const file = JSON.parse(sessionText()) as { refreshToken: string };
		const [version, iv, data = ""] = file.refreshToken.split(".");
		file.refreshToken = [version, iv, `${data.slice(0, -2)}AA`].join(".");
		writeFileSync(join(dir, SESSION_FILE), JSON.stringify({ ...JSON.parse(sessionText()), refreshToken: file.refreshToken }));
		await expect(session.getAccessToken(TUNNEL)).rejects.toThrow(/sign-in on this machine cannot be opened/);
		expect(fake.used).toEqual([]);
	});

	test("a new sign-in replaces the session and revokes the grant it held", async () => {
		const revoked: { refreshToken: string; clientId: string }[] = [];
		const session = new IdentitySession(
			dir,
			deps(rotatingRefresh().refresh, {
				revoke: async (_e, refreshToken, clientId) => void revoked.push({ refreshToken, clientId }),
			}),
		);
		await signedIn(session, NOW - 1);
		const { info, revokeError } = await session.replace(
			"https://idp",
			{ accessToken: fakeJwt("acc_bob"), refreshToken: "rt-new", idToken: fakeJwt("acc_bob"), expiresIn: 300 },
			TUNNEL,
		);
		expect(revokeError).toBeUndefined();
		expect(info.sub).toBe("acc_bob");
		expect(info.email).toBeUndefined();
		expect(accountLabel(info)).toBe("acc_bob");
		expect(revoked).toEqual([{ refreshToken: "rt-1", clientId: "tunelo-cli" }]);
		expect(sessionText()).not.toContain("rt-new");
	});

	test("keeps the email of the ID token, so the terminal names the account by it", async () => {
		const session = new IdentitySession(dir, deps(rotatingRefresh().refresh));
		const { info } = await session.replace(
			"https://idp",
			{ accessToken: fakeJwt("acc_bob"), refreshToken: "rt-new", idToken: fakeJwt("acc_bob", { email: "bob@example.com" }), expiresIn: 300 },
			TUNNEL,
		);
		expect(info).toMatchObject({ sub: "acc_bob", email: "bob@example.com" });
		expect(session.info()).toMatchObject({ sub: "acc_bob", email: "bob@example.com" });
		expect(accountLabel(info)).toBe("bob@example.com");
		// A refresh rewrites the file and keeps the email.
		expect((await session.renew(0)).renewed).toBe(true);
		expect(session.info()?.email).toBe("bob@example.com");
	});

	test("sign-out forgets the session even when revoking fails", async () => {
		const session = new IdentitySession(
			dir,
			deps(rotatingRefresh().refresh, {
				revoke: async () => {
					throw new Error("offline");
				},
			}),
		);
		await signedIn(session, NOW - 1);
		const out = await session.signOut();
		expect(out?.revokeError?.message).toBe("offline");
		expect(session.info()).toBeUndefined();
		expect(await session.signOut()).toBeNull();
	});

	test("a resource outside the grant is refused before any request, so the refresh token is not burnt", async () => {
		const fake = rotatingRefresh();
		const session = new IdentitySession(dir, deps(fake.refresh));
		await signedIn(session, NOW - 1);
		await expect(session.getAccessToken(CHAT)).rejects.toBeInstanceOf(ResourceNotGrantedError);
		await expect(session.getAppToken("chat")).rejects.toBeInstanceOf(ResourceNotGrantedError);
		expect(fake.used).toEqual([]);
		expect(session.covers("chat")).toBe(false);
		expect(session.covers("localman")).toBe(false);
	});

	test("every refresh of a tunelo-agent session names its resource", async () => {
		const fake = rotatingRefresh();
		const session = new IdentitySession(dir, deps(fake.refresh));
		const issuer = "https://auth.example";
		const resources = appResources(issuer);
		expect(resources).toEqual({
			tunnel: "https://tunnel.example",
			chat: "https://chat.example/mcp",
			localman: "https://localman.example/mcp",
			kb: "https://kb.example/mcp",
			hanhtrinh: "https://hanhtrinh.example/mcp",
		});
		await session.replace(
			issuer,
			{ accessToken: "at-old", refreshToken: "rt-1", idToken: fakeJwt("acc_alice"), expiresIn: 0 },
			resources.tunnel,
			AGENT_CLIENT_ID,
			Object.values(resources),
		);
		for (const app of ["chat", "localman", "tunnel", "kb", "hanhtrinh"] as const) {
			expect(session.covers(app)).toBe(true);
			await session.getAppToken(app);
		}
		expect(fake.used.map((u) => u.resource)).toEqual([resources.chat, resources.localman, resources.tunnel, resources.kb, resources.hanhtrinh]);
		expect(fake.used.every((u) => u.clientId === AGENT_CLIENT_ID)).toBe(true);
		expect(JSON.parse(sessionText()).resources).toEqual([resources.tunnel, resources.chat, resources.localman, resources.kb, resources.hanhtrinh]);
	});

	test("a sign-in from before the Knowledge Base refreshes its own apps and never asks for kb", async () => {
		const fake = rotatingRefresh();
		const session = new IdentitySession(dir, deps(fake.refresh));
		const resources = appResources("https://auth.example");
		// What `tunelo login` recorded before kb joined the sign-in.
		await session.replace(
			"https://auth.example",
			{ accessToken: "at-old", refreshToken: "rt-1", idToken: fakeJwt("acc_alice"), expiresIn: 0 },
			resources.tunnel,
			AGENT_CLIENT_ID,
			[resources.tunnel, resources.chat, resources.localman],
		);
		await expect(session.getAppToken("kb")).rejects.toBeInstanceOf(ResourceNotGrantedError);
		expect(fake.used).toEqual([]);
		for (const app of ["chat", "localman", "tunnel"] as const) await session.getAppToken(app);
		await expect(session.getAppToken("kb")).rejects.toBeInstanceOf(ResourceNotGrantedError);
		expect(fake.used.map((u) => u.resource)).toEqual([resources.chat, resources.localman, resources.tunnel]);
		expect(session.covers("kb")).toBe(false);
		// The refresh token rotated through all of it and still works.
		expect(fake.used.map((u) => u.refreshToken)).toEqual(["rt-1", "rt-2", "rt-3"]);
	});

	test("a session file written before resources were recorded keeps what its client always held", async () => {
		const session = new IdentitySession(dir, deps(rotatingRefresh().refresh));
		await session.adopt({ issuer: "https://auth.example", sub: "acc_alice", refreshToken: "rt-1" }, "https://tunnel.example");
		const stored = JSON.parse(sessionText()) as Record<string, unknown>;
		delete stored.resources;
		writeFileSync(join(dir, SESSION_FILE), JSON.stringify(stored));
		expect(session.covers("tunnel")).toBe(true);
		expect(session.covers("chat")).toBe(false);
		writeFileSync(join(dir, SESSION_FILE), JSON.stringify({ ...stored, clientId: AGENT_CLIENT_ID }));
		expect(session.covers("chat")).toBe(true);
		expect(session.covers("localman")).toBe(true);
		// None of those sign-ins had the Knowledge Base: never asked for it.
		expect(session.covers("kb")).toBe(false);
	});

	describe("renewal", () => {
		const HOUR = 60 * 60_000;
		const RECENT = 20 * HOUR;

		function storedRenewedAt(): unknown {
			return (JSON.parse(sessionText()) as Record<string, unknown>).renewedAt;
		}

		test("refreshes a grant whose access token is still good, and saves the rotated refresh token and the time", async () => {
			const fake = rotatingRefresh();
			let clock = NOW;
			const session = new IdentitySession(dir, deps(fake.refresh, { now: () => clock }));
			await signedIn(session, NOW + 10 * 60_000);
			expect(session.lastRenewedAt()).toBeUndefined();
			expect(await session.renew(RECENT)).toEqual({ renewed: true, renewedAt: NOW });
			expect(fake.used).toEqual([{ refreshToken: "rt-1", resource: TUNNEL, clientId: "tunelo-cli" }]);
			expect(storedRenewedAt()).toBe(NOW);
			expect(session.lastRenewedAt()).toBe(NOW);
			// The new access token is stored too: no refresh to get it.
			expect(await session.getAccessToken(TUNNEL)).not.toBe("at-old");
			expect(fake.used).toHaveLength(1);
			// The next renewal uses the rotated refresh token.
			clock = NOW + 21 * HOUR;
			await session.renew(RECENT);
			expect(fake.used.map((u) => u.refreshToken)).toEqual(["rt-1", "rt-2"]);
			expect(storedRenewedAt()).toBe(clock);
		});

		test("is skipped when the grant was renewed within the window, by any process", async () => {
			const fake = rotatingRefresh();
			let clock = NOW;
			const session = new IdentitySession(dir, deps(fake.refresh, { now: () => clock }));
			await signedIn(session, NOW - 1);
			await session.renew(RECENT);
			clock = NOW + 19 * HOUR;
			const other = new IdentitySession(dir, deps(fake.refresh, { now: () => clock }));
			expect(await other.renew(RECENT)).toEqual({ renewed: false, renewedAt: NOW });
			expect(fake.used).toHaveLength(1);
		});

		test("a sign-in counts as a renewal", async () => {
			const fake = rotatingRefresh();
			const session = new IdentitySession(dir, deps(fake.refresh));
			await signedInAgent(session, NOW + 10 * 60_000);
			expect(session.lastRenewedAt()).toBe(NOW);
			expect((await session.renew(RECENT)).renewed).toBe(false);
			expect(fake.used).toEqual([]);
		});

		test("an ordinary refresh records the time too", async () => {
			const fake = rotatingRefresh();
			const session = new IdentitySession(dir, deps(fake.refresh));
			await signedIn(session, NOW - 1);
			await session.getAccessToken(TUNNEL);
			expect(storedRenewedAt()).toBe(NOW);
		});

		test("two processes renewing at once rotate the refresh token only once", async () => {
			const fake = rotatingRefresh();
			const session = new IdentitySession(dir, deps(fake.refresh));
			await signedIn(session, NOW + 10 * 60_000);
			const other = new IdentitySession(dir, deps(fake.refresh));
			const results = await Promise.all([session.renew(RECENT), other.renew(RECENT)]);
			expect(fake.used.map((u) => u.refreshToken)).toEqual(["rt-1"]);
			expect(results.map((r) => r.renewed).sort()).toEqual([false, true]);
		});

		test("refreshes the tunnel of a tunelo-agent grant", async () => {
			const fake = rotatingRefresh();
			const session = new IdentitySession(dir, deps(fake.refresh));
			const resources = appResources("https://auth.example");
			await session.replace(
				"https://auth.example",
				{ accessToken: "at-old", refreshToken: "rt-1", idToken: fakeJwt("acc_alice"), expiresIn: 600 },
				resources.chat,
				AGENT_CLIENT_ID,
				[resources.chat, resources.tunnel],
			);
			await session.renew(0);
			expect(fake.used).toEqual([{ refreshToken: "rt-1", resource: resources.tunnel, clientId: AGENT_CLIENT_ID }]);
		});

		test("a dead grant ends the session", async () => {
			const session = new IdentitySession(
				dir,
				deps(async () => {
					throw new OAuthResponseError("invalid_grant", 400);
				}),
			);
			await signedIn(session, NOW + 10 * 60_000);
			await expect(session.renew(RECENT)).rejects.toBeInstanceOf(SessionExpiredError);
			expect(session.info()).toBeUndefined();
		});

		test("a network failure is thrown once, without retrying inside, and keeps the session", async () => {
			let calls = 0;
			const session = new IdentitySession(
				dir,
				deps(async () => {
					calls++;
					throw new TypeError("fetch failed");
				}),
			);
			await signedIn(session, NOW + 10 * 60_000);
			await expect(session.renew(RECENT)).rejects.toThrow("fetch failed");
			expect(calls).toBe(1);
			expect(session.info()?.sub).toBe("acc_alice");
			expect(session.lastRenewedAt()).toBeUndefined();
		});

		test("no session means sign in first", async () => {
			await expect(new IdentitySession(dir).renew(RECENT)).rejects.toBeInstanceOf(SessionExpiredError);
		});
	});
});

describe("scopes in the real access token", () => {
	const OLD_CHAT = "chat:read chat:write machines:write";
	const FULL_CHAT = `${OLD_CHAT} kb:read kb:write`;
	const resources = appResources("https://idp");

	/** Signed in as tunelo-agent for every app, holding a Chat token with `scope`. */
	async function withChatToken(session: IdentitySession, scope: string): Promise<void> {
		await session.replace(
			"https://idp",
			{ accessToken: fakeJwt("acc_alice", { scope }), refreshToken: "rt-1", idToken: fakeJwt("acc_alice"), expiresIn: 900 },
			resources.chat,
			AGENT_CLIENT_ID,
			Object.values(resources),
		);
	}

	/** A refresh answering with an access token that carries `scope`. */
	function refreshWith(scope: string) {
		const used: string[] = [];
		const refresh = async (_e: IdpEndpoints, _rt: string, resource: string): Promise<TokenSet> => {
			used.push(resource);
			return { accessToken: fakeJwt("acc_alice", { scope }), refreshToken: `rt-${used.length + 1}`, idToken: null, expiresIn: 900 };
		};
		return { used, refresh };
	}

	test("read from the token's scope claim; a token without one holds none", () => {
		expect(tokenScopes(fakeJwt("acc_alice", { scope: "chat:read  kb:read" }))).toEqual(["chat:read", "kb:read"]);
		expect(tokenScopes(fakeJwt("acc_alice"))).toEqual([]);
		expect(tokenScopes("opaque-token")).toEqual([]);
		expect(tokenScopes("a.!!!not-json.c")).toEqual([]);
		expect(scopesMissingFrom(fakeJwt("acc_alice", { scope: OLD_CHAT }), APP_SCOPES.chat)).toEqual(["kb:read", "kb:write"]);
	});

	test("tunelo login asks for every scope any app it signs in for needs, at each Hành Trình level", () => {
		for (const level of ["off", "on", "money"] as const) {
			const asked = new Set(agentScopeFor(level).split(" "));
			for (const app of agentAppsFor(level)) for (const scope of requiredScopesFor(app, level)) expect(asked).toContain(scope);
		}
	});

	test("Hành Trình's scopes and resource follow the machine's level", () => {
		const ht = (level: "off" | "on" | "money") => agentScopeFor(level).split(" ").filter((s) => s.startsWith("ht:"));
		expect(ht("off")).toEqual([]);
		expect(ht("on")).toEqual(["ht:read", "ht:write"]);
		expect(ht("money")).toEqual(["ht:read", "ht:write", "ht:money"]);
		expect(agentScopeFor("off").split(" ")).toEqual(expect.arrayContaining(["openid", "offline_access", "tunnels:open", "kb:write"]));
		expect(agentAppsFor("off")).toEqual(["tunnel", "chat", "localman", "kb"]);
		expect(agentAppsFor("on")).toEqual(["tunnel", "chat", "localman", "kb", "hanhtrinh"]);
		expect(agentAppsFor("money")).toEqual(["tunnel", "chat", "localman", "kb", "hanhtrinh"]);
		expect(requiredScopesFor("hanhtrinh", "money")).toEqual(["ht:read", "ht:write", "ht:money"]);
		expect(requiredScopesFor("hanhtrinh", "off")).toEqual([]);
		expect(requiredScopesFor("chat", "off")).toEqual(APP_SCOPES.chat);
	});

	test("a token that holds everything needs no refresh", async () => {
		const idp = refreshWith(FULL_CHAT);
		const session = new IdentitySession(dir, deps(idp.refresh, { revoke: async () => {} }));
		await withChatToken(session, FULL_CHAT);
		expect(await session.missingScopes("chat")).toEqual([]);
		expect(idp.used).toEqual([]);
	});

	test("a token that lacks a scope is refreshed once: a newer token may hold it", async () => {
		const idp = refreshWith(FULL_CHAT);
		const session = new IdentitySession(dir, deps(idp.refresh, { revoke: async () => {} }));
		await withChatToken(session, OLD_CHAT);
		expect(await session.missingScopes("chat")).toEqual([]);
		expect(idp.used).toEqual([resources.chat]);
	});

	test("still lacking after the refresh: names the missing scopes and the command that grants them", async () => {
		const idp = refreshWith(OLD_CHAT);
		const session = new IdentitySession(dir, deps(idp.refresh, { revoke: async () => {} }));
		await withChatToken(session, OLD_CHAT);
		expect(await session.missingScopes("chat")).toEqual(["kb:read", "kb:write"]);
		// A successful refresh proves nothing: only what the token carries counts.
		expect(idp.used).toEqual([resources.chat]);
		const err = await session.requireScopes("chat").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(InsufficientScopeError);
		expect((err as InsufficientScopeError).missing).toEqual(["kb:read", "kb:write"]);
		expect((err as Error).message).toBe(
			"This machine's sign-in lacks for Chat and its Knowledge Base: kb:read kb:write. Run `tunelo login`: it asks again for everything tunelo needs.",
		);
	});

	test("an app outside the grant is refused before any request", async () => {
		const idp = refreshWith(FULL_CHAT);
		const session = new IdentitySession(dir, deps(idp.refresh, { revoke: async () => {} }));
		await session.replace(
			"https://idp",
			{ accessToken: fakeJwt("acc_alice", { scope: FULL_CHAT }), refreshToken: "rt-1", idToken: fakeJwt("acc_alice"), expiresIn: 900 },
			resources.chat,
			AGENT_CLIENT_ID,
			[resources.tunnel, resources.chat],
		);
		await expect(session.missingScopes("hanhtrinh")).rejects.toBeInstanceOf(ResourceNotGrantedError);
		expect(idp.used).toEqual([]);
	});

	test("the generation changes with a new sign-in, never with a refresh", async () => {
		const idp = refreshWith(OLD_CHAT);
		const session = new IdentitySession(dir, deps(idp.refresh, { revoke: async () => {} }));
		expect(session.generation()).toBeUndefined();
		await withChatToken(session, OLD_CHAT);
		const first = session.generation();
		expect(first).toBeTruthy();
		await session.missingScopes("chat");
		expect(idp.used).toHaveLength(1);
		expect(session.generation()).toBe(first);
		await withChatToken(session, FULL_CHAT);
		expect(session.generation()).not.toBe(first);
	});
});
