// The access the AI sessions of Chat conversations have on this machine, as its owner set it. Kept in the machine's
// config, never sent to the server. config.json is read as untrusted: anything that is not a known level or an
// absolute path is dropped or falls back to the safe default.
import { isAbsolute, resolve } from "node:path";
import { ACTIONS, type Action, type ChatAccess, type MachineAccess, SCOPES, type Scope } from "./effective-access.ts";

export const MAX_LIST = 50;
/** Chats with access of their own; one more is refused rather than dropping another chat's narrowing. */
export const MAX_CHATS = 500;
const MAX_NAME = 200;
const CHAT_ID = /^[1-9][0-9]{0,18}$/;

/** One chat's own access as config.json holds it; a missing field follows the machine. */
export interface StoredChat {
  scope?: Scope;
  action?: Action;
  folders?: string[];
  mcp?: string[];
}

/** What config.json holds; a missing field is the default. */
export interface StoredChatAccess {
  scope?: Scope;
  action?: Action;
  folders?: string[];
  mcp?: string[];
  blockedFolders?: string[];
  /** By chat id. */
  chats?: Record<string, StoredChat>;
}

/** A chat's own access as a frame gives it: an unknown level follows the machine, a list is used only when narrowed. */
export interface ChatAccessInput {
  scope?: unknown;
  action?: unknown;
  folders?: unknown;
  mcp?: unknown;
}

export interface ChatAccessSettings extends MachineAccess {
  /** Folders the owner added to the ones that are always closed to a chat's session. */
  blockedFolders: readonly string[];
}

export interface ChatAccessDeps {
  read: () => StoredChatAccess | undefined;
  write: (next: StoredChatAccess) => void;
  /** The folders of the machine's projects: what a session may use until the owner picks others. */
  projectDirs: () => readonly string[];
}

const isScope = (v: unknown): v is Scope => typeof v === "string" && (SCOPES as readonly string[]).includes(v);
const isAction = (v: unknown): v is Action => typeof v === "string" && (ACTIONS as readonly string[]).includes(v);

/** Absolute folders, normalised, once each, at most MAX_LIST; anything else is dropped. */
function cleanFolders(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string" || !isAbsolute(item)) continue;
    const dir = resolve(item);
    if (!out.includes(dir)) out.push(dir);
    if (out.length >= MAX_LIST) break;
  }
  return out;
}

function cleanNames(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const name = item.trim();
    if (name === "" || name.length > MAX_NAME || out.includes(name)) continue;
    out.push(name);
    if (out.length >= MAX_LIST) break;
  }
  return out;
}

/** A stored chat's access, cleaned; undefined when it narrows nothing. */
function cleanChat(stored: unknown): ChatAccess | undefined {
  if (typeof stored !== "object" || stored === null) return undefined;
  const raw = stored as Record<string, unknown>;
  const out: { -readonly [K in keyof ChatAccess]: ChatAccess[K] } = {};
  if (isScope(raw.scope)) out.scope = raw.scope;
  if (isAction(raw.action)) out.action = raw.action;
  // A list that is there but not a list narrows to nothing rather than falling back to the machine's whole list.
  if (raw.folders !== undefined) out.folders = cleanFolders(raw.folders);
  if (raw.mcp !== undefined) out.mcp = cleanNames(raw.mcp);
  return Object.keys(out).length === 0 ? undefined : out;
}

export class ChatAccessStore {
  private readonly listeners = new Set<(settings: ChatAccessSettings) => void>();

  constructor(private readonly deps: ChatAccessDeps) {}

  /** What the owner set; the narrower, asking defaults where nothing was set. */
  settings(): ChatAccessSettings {
    const stored = this.deps.read() ?? {};
    return {
      scope: isScope(stored.scope) ? stored.scope : "folders",
      action: isAction(stored.action) ? stored.action : "ask",
      folders: stored.folders === undefined ? cleanFolders(this.deps.projectDirs()) : cleanFolders(stored.folders),
      mcp: cleanNames(stored.mcp),
      blockedFolders: cleanFolders(stored.blockedFolders),
    };
  }

  /** Replaces the setting. A level that is not known is refused, so a bad frame never widens access. */
  set(input: { scope: unknown; action: unknown; folders: unknown; mcp: unknown; blockedFolders: unknown }): ChatAccessSettings {
    if (!isScope(input.scope)) throw new Error("chat access: unknown scope");
    if (!isAction(input.action)) throw new Error("chat access: unknown action");
    const chats = this.deps.read()?.chats;
    this.deps.write({
      ...(chats ? { chats } : {}),
      scope: input.scope,
      action: input.action,
      folders: cleanFolders(input.folders),
      mcp: cleanNames(input.mcp),
      blockedFolders: cleanFolders(input.blockedFolders),
    });
    const settings = this.settings();
    for (const listener of this.listeners) listener(settings);
    return settings;
  }

  /** The chat's own access; undefined when it follows the machine. */
  chat(chatId: string): ChatAccess | undefined {
    return cleanChat(this.deps.read()?.chats?.[chatId]);
  }

  /** Every chat with access of its own, by chat id. */
  chats(): [string, ChatAccess][] {
    const out: [string, ChatAccess][] = [];
    for (const [chatId, stored] of Object.entries(this.deps.read()?.chats ?? {})) {
      const access = CHAT_ID.test(chatId) ? cleanChat(stored) : undefined;
      if (access) out.push([chatId, access]);
    }
    return out;
  }

  /**
   * Sets one chat's own access; one that narrows nothing goes back to the machine's. A level the store does not know
   * follows the machine rather than being taken as wider, and effectiveAccess never lets a chat exceed the machine.
   */
  setChat(chatId: string, input: ChatAccessInput): ChatAccessSettings {
    if (!CHAT_ID.test(chatId)) throw new Error("chat access: bad chat id");
    const next: StoredChat = {};
    if (isScope(input.scope)) next.scope = input.scope;
    if (isAction(input.action)) next.action = input.action;
    if (input.folders !== undefined) next.folders = cleanFolders(input.folders);
    if (input.mcp !== undefined) next.mcp = cleanNames(input.mcp);
    const stored = this.deps.read() ?? {};
    const chats = Object.fromEntries(Object.entries(stored.chats ?? {}).filter(([id]) => id !== chatId));
    if (Object.keys(next).length > 0) {
      if (stored.chats?.[chatId] === undefined && Object.keys(chats).length >= MAX_CHATS) throw new Error("chat access: too many chats with access of their own");
      chats[chatId] = next;
    }
    this.deps.write({ ...stored, chats });
    const settings = this.settings();
    for (const listener of this.listeners) listener(settings);
    return settings;
  }

  onChange(listener: (settings: ChatAccessSettings) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
