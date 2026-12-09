// The chat access setting as devices get it and give it (ChatAccessState, ChatAccessSet).
import type { MessageInitShape } from "@bufbuild/protobuf";
import {
  ChatAccessAction,
  type ChatAccessChat as WireChat,
  type ChatAccessChatSchema,
  ChatAccessScope,
  type ChatAccessSettings as WireSettings,
  type ChatAccessStateSchema,
} from "@achoo254/chat-proto/remote/remote";
import type { ChatAccessInput, ChatAccessSettings } from "./access-store.ts";
import type { Action, ChatAccess, Scope } from "./effective-access.ts";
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

/** A chat's own access as the store takes it: a list counts only when the frame says it narrows. */
export function chatFromWire(wire: WireChat): ChatAccessInput {
  return {
    scope: scopeFromWire(wire.scope),
    action: actionFromWire(wire.action),
    folders: wire.narrowFolders ? wire.folders : undefined,
    mcp: wire.narrowMcp ? wire.mcp : undefined,
  };
}

function chatToWire(chatId: string, access: ChatAccess): MessageInitShape<typeof ChatAccessChatSchema> {
  return {
    chatId: BigInt(chatId),
    scope: access.scope ? SCOPE_TO_WIRE[access.scope] : ChatAccessScope.UNSPECIFIED,
    action: access.action ? ACTION_TO_WIRE[access.action] : ChatAccessAction.UNSPECIFIED,
    narrowFolders: access.folders !== undefined,
    folders: [...(access.folders ?? [])],
    narrowMcp: access.mcp !== undefined,
    mcp: [...(access.mcp ?? [])],
  };
}

export interface ChatAccessStateInput {
  settings: ChatAccessSettings;
  /** Chats with access of their own, by chat id. */
  chats: readonly [string, ChatAccess][];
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
    chats: input.chats.map(([chatId, access]) => chatToWire(chatId, access)),
  };
}
