/**
 * The device sign-in of `tunelo login` as the client `tunelo-agent`: one
 * approval for the tunnel, Chat, Localman, the Knowledge Base and, when the
 * machine turned it on, Hành Trình (RFC 8628, RFC 8707).
 *
 * Every request to the token endpoint carries `resource`, every poll
 * included: the grant holds several resources, so the IdP cannot pick one and
 * answers `invalid_target`, which burns the approved device code. The IdP
 * shows no link with the code filled in for this client: the person types
 * the code.
 */
import {
	type DeviceAuthorization,
	type IdpEndpoints,
	type TokenSet,
	pollForTokens,
	startDeviceAuthorization,
} from "@tunelo/client";
import type { HanhtrinhAccess } from "../config.ts";
import { AGENT_CLIENT_ID, type AppName, agentAppsFor, agentScopeFor, appResources } from "./session.ts";

/** RFC 8628: poll every 5 s when the IdP names no interval. */
const DEFAULT_INTERVAL_S = 5;

/** Starts the sign-in for every app of `issuer` at Hành Trình access `level` (agentAppsFor, agentScopeFor). */
export function startAgentAuthorization(
	endpoints: IdpEndpoints,
	issuer: string,
	deviceName: string,
	level: HanhtrinhAccess,
): Promise<DeviceAuthorization> {
	const resources = appResources(issuer);
	return startDeviceAuthorization(endpoints, deviceName, agentAppsFor(level).map((app) => resources[app]), {
		clientId: AGENT_CLIENT_ID,
		scope: agentScopeFor(level),
	});
}

export interface AgentPollOptions {
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
}

/**
 * Polls until the person approves (RFC 8628 §3.5, as `pollForTokens` does)
 * and resolves with the tokens of `app`: an access token for its resource.
 */
export function pollAgentTokens(
	endpoints: IdpEndpoints,
	issuer: string,
	authorization: DeviceAuthorization,
	app: AppName,
	options: AgentPollOptions = {},
): Promise<TokenSet> {
	const interval = authorization.interval > 0 ? authorization.interval : DEFAULT_INTERVAL_S;
	return pollForTokens(endpoints, { ...authorization, interval }, {
		clientId: AGENT_CLIENT_ID,
		resource: appResources(issuer)[app],
		...(options.sleep ? { sleep: options.sleep } : {}),
		...(options.now ? { now: options.now } : {}),
	});
}
