import { hostname } from "node:os";
import {
	IDP_DEFAULTS,
	deviceNameForIdp,
	discover,
	serverIdentity,
} from "@tunelo/client";
import type { Command } from "commander";
import { type MachineSetupDeps, connectMachine, defaultMachineSetupDeps, serviceProblem } from "../commands/login.ts";
import { ConfigStore, type HanhtrinhAccess, configDir, hanhtrinhAccessOf } from "../config.ts";
import { pollAgentTokens, startAgentAuthorization } from "../identity/agent-login.ts";
import { updateSettings } from "../identity/cli-settings.ts";
import { checkSignIn, describeGaps } from "../identity/sign-in-check.ts";
import { AGENT_CLIENT_ID, type AppName, accountLabel, agentAppsFor, appResources, identitySession } from "../identity/session.ts";
import { getApiBaseUrl, verifyKey } from "./api-client.js";
import { openBrowser } from "./open-browser.js";
import { printServerMigration, resolveServerUrl } from "./server-url.js";

/** `--server` as an origin; anything but an http(s) URL is refused. */
function normalizeServer(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw.includes("://") ? raw : `https://${raw}`);
	} catch {
		fail("--server must be a URL such as https://tunnel.example.com");
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		fail("--server must use https");
	}
	return url.origin;
}

function fail(message: string): never {
	console.error(`  ${message}`);
	process.exit(1);
}

/** `--legacy-key`: CI without a browser keeps using an anonymous token. */
async function saveLegacyKey(key: string): Promise<void> {
	const baseUrl = getApiBaseUrl(
		resolveServerUrl(undefined, printServerMigration),
	);
	const result = await verifyKey(baseUrl, key).catch((err: Error) =>
		fail(`Could not reach the server: ${err.message}`),
	);
	if (!result.valid || result.kind !== "legacy") {
		fail("That token is not a valid anonymous access token.");
	}
	updateSettings((settings) => ({ ...settings, key }));
	console.log("  ✓ Token verified & saved. Run: tunelo http <port>");
}

/**
 * The IdP that signs in for `serverUrl`, from its host (`tunnel.<d>` →
 * `https://auth.<d>`); `TUNELO_AUTH_ISSUER` points tunelo at a staging or
 * local IdP instead.
 */
function issuerFor(serverUrl: string): string {
	return (
		process.env.TUNELO_AUTH_ISSUER ??
		serverIdentity(serverUrl)?.issuer ??
		IDP_DEFAULTS.issuer
	).replace(/\/+$/, "");
}

/** How the approval line names the apps asked for; the Knowledge Base is part of Chat's entry. */
function approvalApps(level: HanhtrinhAccess): string {
	const names: Record<AppName, string | undefined> = {
		tunnel: "Tunelo",
		chat: "Chat and its Knowledge Base",
		localman: "Localman",
		hanhtrinh: level === "money" ? "Hành Trình with income and salary" : level === "intel" ? "Hành Trình (security news only)" : "Hành Trình",
	};
	return agentAppsFor(level)
		.map((app) => names[app])
		.filter((name) => name !== undefined)
		.join(", ");
}

/**
 * Device sign-in at `issuer` as `tunelo-agent`, for every app of Hành Trình
 * access `level` at once (agentAppsFor). The current session (an older `tunelo-cli` one
 * included) stays in use until the new one is saved, and its grant is
 * revoked only then: a failed or abandoned sign-in leaves it working.
 * Rejects with the reason; the caller decides how to end.
 */
async function deviceLogin(issuer: string, level: HanhtrinhAccess): Promise<string> {
	const endpoints = await discover(issuer).catch((err: Error) => {
		throw new Error(`Could not reach ${issuer}: ${err.message}`);
	});
	const authorization = await startAgentAuthorization(
		endpoints,
		issuer,
		deviceNameForIdp(hostname()),
		level,
	);

	// The IdP fills the code in only for a browser at the same address as this
	// machine; elsewhere the page asks for the code shown here.
	console.log();
	console.log(`  Approve this machine in the browser (${approvalApps(level)}):`);
	console.log(`  ${authorization.verificationUriComplete ?? authorization.verificationUri}`);
	console.log(`  Code: ${authorization.userCode} (type it if the page asks; open ${authorization.verificationUri} on another device)`);
	console.log();
	console.log("  Waiting for approval...");
	await openBrowser(authorization.verificationUriComplete ?? authorization.verificationUri);

	const tokens = await pollAgentTokens(endpoints, issuer, authorization, "tunnel");
	const resources = appResources(issuer);
	const { info, revokeError } = await identitySession(configDir()).replace(
		issuer,
		tokens,
		resources.tunnel,
		AGENT_CLIENT_ID,
		agentAppsFor(level).map((app) => resources[app]),
	);
	if (revokeError) {
		console.error(
			`  Could not revoke the previous sign-in at ${issuer} (${revokeError.message}); revoke it at ${issuer}/account.`,
		);
	}
	return accountLabel(info);
}

/**
 * Signs this machine in for `serverUrl` unless it already is (or `force`).
 * "Already" means every app's real access token carries the scopes tunelo
 * needs at the machine's Hành Trình access (sign-in-check.ts); otherwise the sign-in asks again for all of them,
 * never only the missing ones. Resolves with the account (its email, else its
 * id), and whether a sign-in happened now; rejects when the sign-in fails
 * (the stored session is then unchanged).
 */
export async function signInForServer(
	serverUrl: string,
	force = false,
): Promise<{ account: string; signedInNow: boolean }> {
	const issuer = issuerFor(serverUrl);
	const level = hanhtrinhAccessOf(new ConfigStore(configDir()).get());
	const session = identitySession(configDir());
	const existing = session.info();
	// Another IdP: its session replaces this one (one session). A stored
	// session that no longer opens, or one of the tunnel-only client of
	// older installs, is signed in again without --force.
	if (
		existing?.issuer === issuer &&
		existing.clientId === AGENT_CLIENT_ID &&
		!force &&
		(await session.isUsable())
	) {
		const check = await checkSignIn(session, level);
		if (check.kind === "complete" || check.kind === "unknown") {
			if (check.kind === "unknown") {
				console.log(`  Could not check what this sign-in allows now (${check.reason}); keeping it.`);
			}
			console.log(
				`  Already signed in (${accountLabel(existing)}). Use --force to sign in again.`,
			);
			return { account: accountLabel(existing), signedInNow: false };
		}
		if (check.kind === "lacking") {
			for (const line of describeGaps(check.gaps)) console.log(`  ${line}.`);
			console.log("  Signing in again for everything tunelo needs.");
		}
	}
	const account = await deviceLogin(issuer, level);
	// Asked once per run: approving again would not change what the IdP grants.
	const after = await checkSignIn(session, level);
	if (after.kind === "lacking") {
		for (const line of describeGaps(after.gaps)) {
			console.error(`  The identity provider did not grant it: ${line}.`);
		}
	}
	return { account, signedInNow: true };
}

export function registerLoginCommand(
	program: Command,
	setup: MachineSetupDeps = defaultMachineSetupDeps,
): void {
	program
		.command("login")
		.description(
			"Sign in with your account and connect this machine: AI Agent in Chat, tunnels and Localman (opens the browser)",
		)
		.option(
			"--legacy-key [token]",
			"Save an anonymous access token instead (CI, no browser); without a value it is read from TUNELO_KEY, keeping it out of shell history",
		)
		.option("-f, --force", "Sign in again even if already signed in")
		.option(
			"-s, --server <url>",
			"Tunelo server to sign in for (https://tunnel.<domain>); it becomes the default server",
		)
		.action(
			async (options: {
				legacyKey?: string | boolean;
				force?: boolean;
				server?: string;
			}) => {
				if (options.legacyKey !== undefined) {
					const key =
						typeof options.legacyKey === "string"
							? options.legacyKey
							: process.env.TUNELO_KEY;
					if (!key) fail("Pass the token or set TUNELO_KEY.");
					await saveLegacyKey(key);
					return;
				}
				// Said before the sign-in, not after the person approved it.
				const problem = await serviceProblem(setup);
				if (problem) {
					console.log(`  ${problem}.`);
					console.log("  Signing in for tunnels only.");
				}
				const serverUrl = options.server
					? normalizeServer(options.server)
					: resolveServerUrl(undefined, printServerMigration);
				const { account, signedInNow } = await signInForServer(
					serverUrl,
					options.force === true,
				).catch((err: Error) => fail(err.message));
				if (options.server) {
					updateSettings((settings) => ({ ...settings, server: serverUrl }));
				}
				if (signedInNow) console.log(`  ✓ Signed in (${account}).`);
				if (problem) {
					console.log("  Run: tunelo http <port>");
					return;
				}
				const code = await connectMachine(configDir(), { signedInNow }, setup);
				if (code !== 0) process.exit(code);
			},
		);
}
