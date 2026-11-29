// The assistant's routing (owner, 28/11/2026): before each message of a
// Chat conversation's AI session, Jev (TypeSafe, with the user's own Advisor
// key on this machine) picks how strong a model the message needs, so a
// quick question does not spend the strong model's share of the plan and a
// hard task gets it. Only the message text goes out, through the same guard
// as Advisor's questions; a message that looks like it holds a secret, a
// sensitive path, or Jev failing leaves the model as it is.
import { outboundBody } from "../advisor/advisor-outbound.ts";
import { type JevClientOptions, weigh } from "../advisor/jev-client.ts";

export type ModelTier = "light" | "standard" | "strong";

/** The Claude model of each tier (providers/claude CLAUDE_CAPABILITIES.models). */
export const CLAUDE_TIER_MODEL: Readonly<Record<ModelTier, string>> = { light: "haiku", standard: "sonnet", strong: "opus" };

const TIERS: readonly ModelTier[] = ["light", "standard", "strong"];
/** A pick below this probability keeps the standard model. */
export const ROUTER_SURE_MIN = 0.55;
/** The router never holds a message longer than this. */
export const ROUTER_TIMEOUT_MS = 4_000;
/** Of a long message, only the end is weighed: the question comes after the chat's context. */
const MESSAGE_CHARS = 600;

const OPTIONS = [
  "light: a quick answer, lookup or short rewrite; a small fast model is enough",
  "standard: ordinary work such as summarising, drafting, a few tool calls over chat, notes or monitoring data",
  "strong: hard reasoning, a multi-step task, code, a plan, or a decision with real consequences",
] as const;

/**
 * The tier `text` needs, or undefined when it cannot be weighed (no key,
 * refused by the guard, Jev failed or unsure). Never throws.
 */
export async function routeTier(
  text: string,
  key: string | undefined,
  isSensitive: (path: string) => boolean,
  signal: AbortSignal,
  opts: JevClientOptions = {},
): Promise<ModelTier | undefined> {
  if (!key || text.trim() === "") return undefined;
  const out = outboundBody(
    {
      kind: "decision",
      question:
        "A person sends this message to their AI assistant inside a chat app; the assistant can read their chats, notes, career records and server monitoring. Which model should answer it?",
      options: [...OPTIONS],
      context: text.trim().slice(-MESSAGE_CHARS),
    },
    isSensitive,
  );
  if (!out.ok) return undefined;
  try {
    const answer = await weigh(out.body, key, signal, { timeoutMs: ROUTER_TIMEOUT_MS, ...opts });
    const tier = TIERS[answer.choice];
    const sure = answer.probabilities[answer.choice] ?? 0;
    if (!tier) return undefined;
    return sure >= ROUTER_SURE_MIN ? tier : "standard";
  } catch {
    return undefined;
  }
}
