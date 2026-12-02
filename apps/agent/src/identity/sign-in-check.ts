/**
 * Whether the stored sign-in still gives every app what tunelo needs, read
 * from the scopes of each app's real access token (session.ts
 * missingScopes, which refreshes once before it says a scope is missing).
 * `tunelo login` signs in again when it does not, instead of stopping at
 * "Already signed in": a grant approved before an app gained a scope keeps
 * the scopes it was approved with, refresh after refresh.
 *
 * What counts depends on the machine's Hành Trình access: off skips
 * Hành Trình, money also needs `ht:money` (session.ts requiredScopesFor).
 *
 * An IdP that cannot be reached says nothing either way: the session is kept
 * and nobody is asked to approve again. The check has its own time limit, as
 * each refresh retries with backoff.
 */
import type { HanhtrinhAccess } from "../config.ts";
import { type AppName, ResourceNotGrantedError, SessionExpiredError, agentAppsFor, describeMissingScopes, requiredScopesFor } from "./session.ts";

/** How long `tunelo login` spends checking before it keeps the session as it is. */
export const SIGN_IN_CHECK_MS = 15_000;

export interface ScopeSource {
  missingScopes(app: AppName, required: readonly string[]): Promise<string[]>;
}

export type ScopeGap = { app: AppName; missing: readonly string[] };

export type SignInCheck =
  | { kind: "complete" }
  /** Some app lacks scopes (or the grant lacks the app): a new sign-in is needed. */
  | { kind: "lacking"; gaps: ScopeGap[] }
  /** The session is gone: a new sign-in is needed. */
  | { kind: "expired" }
  /** Could not tell (the IdP did not answer in time, the key store is locked…). */
  | { kind: "unknown"; reason: string };

/** Checks the apps of a sign-in at Hành Trình access `level` (agentAppsFor), or only `opts.apps`. */
export async function checkSignIn(
  session: ScopeSource,
  level: HanhtrinhAccess,
  opts: { apps?: readonly AppName[]; limitMs?: number } = {},
): Promise<SignInCheck> {
  const apps = opts.apps ?? agentAppsFor(level);
  const limitMs = opts.limitMs ?? SIGN_IN_CHECK_MS;
  let cancel: () => void = () => undefined;
  const timeout = new Promise<SignInCheck>((resolve) => {
    const timer = setTimeout(() => resolve({ kind: "unknown", reason: "the identity provider did not answer in time" }), limitMs);
    timer.unref?.();
    cancel = () => clearTimeout(timer);
  });
  try {
    return await Promise.race([gapsOf(session, apps, level), timeout]);
  } finally {
    cancel();
  }
}

async function gapsOf(session: ScopeSource, apps: readonly AppName[], level: HanhtrinhAccess): Promise<SignInCheck> {
  const gaps: ScopeGap[] = [];
  for (const app of apps) {
    const required = requiredScopesFor(app, level);
    try {
      const missing = await session.missingScopes(app, required);
      if (missing.length > 0) gaps.push({ app, missing });
    } catch (err) {
      if (err instanceof ResourceNotGrantedError) gaps.push({ app, missing: required });
      else if (err instanceof SessionExpiredError) return { kind: "expired" };
      else return { kind: "unknown", reason: err instanceof Error ? err.message : String(err) };
    }
  }
  return gaps.length > 0 ? { kind: "lacking", gaps } : { kind: "complete" };
}

/** One line per app that lacks scopes. */
export function describeGaps(gaps: readonly ScopeGap[]): string[] {
  return gaps.map((g) => describeMissingScopes(g.app, g.missing));
}
