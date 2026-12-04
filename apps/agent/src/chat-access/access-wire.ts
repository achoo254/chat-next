// The chat access setting as devices get it and give it (ChatAccessState, ChatAccessSet).
import type { MessageInitShape } from "@bufbuild/protobuf";
import { ChatAccessAction, ChatAccessScope, type ChatAccessSettings as WireSettings, type ChatAccessStateSchema } from "@achoo254/chat-proto/remote/remote";
import type { ChatAccessSettings } from "./access-store.ts";
import type { Action, Scope } from "./effective-access.ts";
import { providerLimits } from "./provider-limits.ts";

const SCOPE_TO_WIRE: Readonly<Record<Scope, ChatAccessScope>> = {
  "chat-only": ChatAccessScope.CHAT_ONLY,
  folders: ChatAccessScope.FOLDERS,
  machine: ChatAccessScope.MACHINE,
};
const ACTION_TO_WIRE: Readonly<Record<Action, ChatAccessAction>> = {
  "read-only": ChatAccessAction.READ_ONLY,
  ask: ChatAccessAction.ASK,
  free: ChatAccessAction.FREE,
};

export function scopeFromWire(scope: ChatAccessScope): Scope | undefined {
  return (Object.keys(SCOPE_TO_WIRE) as Scope[]).find((key) => SCOPE_TO_WIRE[key] === scope);
}
export function actionFromWire(action: ChatAccessAction): Action | undefined {
  return (Object.keys(ACTION_TO_WIRE) as Action[]).find((key) => ACTION_TO_WIRE[key] === action);
}

/** A frame's setting as the store takes it: an unknown level stays undefined, which the store refuses. */
export function settingsFromWire(wire: WireSettings | undefined): { scope: unknown; action: unknown; folders: unknown; mcp: unknown; blockedFolders: unknown } {
  return {
    scope: wire ? scopeFromWire(wire.scope) : undefined,
    action: wire ? actionFromWire(wire.action) : undefined,
    folders: wire?.folders ?? [],
    mcp: wire?.mcp ?? [],
    blockedFolders: wire?.blockedFolders ?? [],
  };
}

export interface ChatAccessStateInput {
  settings: ChatAccessSettings;
  providerIds: readonly string[];
  sandboxAvailable: boolean;
  platform: string;
}

export function chatAccessStateBody(input: ChatAccessStateInput): MessageInitShape<typeof ChatAccessStateSchema> {
  return {
    settings: {
      scope: SCOPE_TO_WIRE[input.settings.scope],
      action: ACTION_TO_WIRE[input.settings.action],
      folders: [...input.settings.folders],
      mcp: [...input.settings.mcp],
      blockedFolders: [...input.settings.blockedFolders],
    },
    providers: input.providerIds.map((provider) => {
      const limits = providerLimits(provider);
      return { provider, scopes: limits.scopes.map((s) => SCOPE_TO_WIRE[s]), actions: limits.actions.map((a) => ACTION_TO_WIRE[a]) };
    }),
    sandboxAvailable: input.sandboxAvailable,
    platform: input.platform,
  };
}
