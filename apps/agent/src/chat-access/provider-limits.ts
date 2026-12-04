// What each AI program can really keep of the access levels (proved in test/chat-access, see the spike's results).
// A level not listed is not offered, and an AI that holds no scope at all does not run in a chat's panel.
import type { ProviderLimits } from "./effective-access.ts";

const CLAUDE: ProviderLimits = { scopes: ["chat-only", "folders", "machine"], actions: ["read-only", "ask", "free"] };

/** Antigravity (and any AI not listed): it reads files without asking and has no session of its own to fence in. */
const NONE: ProviderLimits = { scopes: [], actions: ["read-only"] };

export function providerLimits(id: string): ProviderLimits {
  return id === "claude" ? CLAUDE : NONE;
}
