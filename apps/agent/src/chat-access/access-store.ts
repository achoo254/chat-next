// The access the AI sessions of Chat conversations have on this machine, as its owner set it. Kept in the machine's
// config, never sent to the server. config.json is read as untrusted: anything that is not a known level or an
// absolute path is dropped or falls back to the safe default.
import { isAbsolute, resolve } from "node:path";
import { ACTIONS, type Action, type MachineAccess, SCOPES, type Scope } from "./effective-access.ts";

export const MAX_LIST = 50;
const MAX_NAME = 200;

/** What config.json holds; a missing field is the default. */
export interface StoredChatAccess {
  scope?: Scope;
  action?: Action;
  folders?: string[];
  mcp?: string[];
  blockedFolders?: string[];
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
    this.deps.write({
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

  onChange(listener: (settings: ChatAccessSettings) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
