/**
 * How one message is judged: Jev (TypeSafe, with the owner's own Advisor key)
 * weighs a text that no longer carries the owner's domains, addresses, brand
 * or product names (intel-watchlist.ts redactWatchlist) and says how likely it
 * is that it touches a hosting and cloud provider's work. The local watchlist
 * decides what Jev must not learn and whether a message names the owner's own
 * infrastructure; Jev decides how much it matters. Thresholds are the owner's:
 * 0.9 hot, 0.6 digest, below that low. Nothing is dropped for its score: the
 * owner chose the groups, so every message of theirs is kept and the score
 * only ranks it.
 */
import { outboundBody } from "../advisor/advisor-outbound.ts";
import { type JevAnswer, type JevClientOptions, type WeighBody, weigh } from "../advisor/jev-client.ts";
import type { WatchHit } from "./intel-watchlist.ts";

export type IntelCategory = "own" | "trend";
export type IntelBand = "hot" | "digest" | "low";
export type IntelTrust = "sourced" | "unverified";

/** From this score a sourced message about the owner's own work is hot. */
export const HOT_MIN = 0.9;
/** From this score a message is for the digest; below it, low. */
export const DIGEST_MIN = 0.6;
/** One message is never weighed longer than this. */
export const INTEL_JEV_TIMEOUT_MS = 8_000;

const QUESTION =
	"A message from a group or channel about information security (the text may have its own names replaced by [tổ chức] and [hạ tầng]). " +
	"The reader works at a hosting, cloud and email provider in Vietnam: its engineers run servers, a control panel, mail and chat products, and look after customers' sites. " +
	"How much does this message matter to that work?";

const OPTIONS = [
	"direct: it names or clearly targets such a provider, its products, domains, customers or the vendors and software it depends on, or describes a flaw or attack that likely applies to what it runs",
	"trend: security news worth knowing for such a provider (a new attack technique, a widely used product's flaw, supply-chain or AI-driven attacks) but not aimed at it",
	"none: unrelated, an advertisement, a job post, chatter, or not about security",
] as const;

/** The question for Jev about `redacted` text (secrets and sensitive paths still held back by the Advisor guard); undefined when the guard refuses it. */
export function intelBody(redacted: string, isSensitive: (path: string) => boolean): WeighBody | undefined {
	const out = outboundBody({ kind: "decision", question: QUESTION, options: [...OPTIONS], context: JSON.stringify({ message: redacted }) }, isSensitive);
	return out.ok ? out.body : undefined;
}

export interface Judgement {
	category: IntelCategory;
	/** How likely the message matters at all: 1 minus the chance that Jev says "none". */
	score: number;
}

/**
 * What Jev's answer and the local hits make of a message. A hit on the owner's
 * own infrastructure or names makes it «own» when Jev says it matters at all;
 * otherwise Jev's pick between direct and trend stands.
 */
export function judge(answer: JevAnswer, hits: readonly WatchHit[]): Judgement {
	const [direct = 0, trend = 0, none = 0] = answer.probabilities;
	const score = Math.min(1, Math.max(0, 1 - none));
	const ownNames = hits.some((h) => h.kind === "domain" || h.kind === "ip" || h.kind === "brand" || h.kind === "product");
	if (answer.choice === 2 && !(ownNames && score >= DIGEST_MIN)) return { category: "trend", score };
	const category: IntelCategory = ownNames || direct >= trend ? "own" : "trend";
	return { category, score };
}

/** Low below the digest threshold; hot only for a message about the owner's own work that points at a primary source (or that several groups carry) and scores high; every other trend is digest. */
export function bandOf(category: IntelCategory, score: number, trust: IntelTrust): IntelBand {
	if (score < DIGEST_MIN) return "low";
	return category === "own" && trust === "sourced" && score >= HOT_MIN ? "hot" : "digest";
}

/** Asks Jev; throws a JevError when it gives no answer. */
export function ask(body: WeighBody, key: string, signal: AbortSignal, opts: JevClientOptions = {}): Promise<JevAnswer> {
	return weigh(body, key, signal, { timeoutMs: INTEL_JEV_TIMEOUT_MS, ...opts });
}
