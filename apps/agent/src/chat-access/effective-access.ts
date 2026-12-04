// What a Chat conversation's AI session may do, worked out from every layer that can narrow it. The machine's own
// setting is the ceiling: a chat, a chat that pushes its messages into a session, the AI that runs it and the operating
// system can only make it smaller, never larger. Every way of opening a session goes through this one function.
import { isAbsolute, relative, resolve, sep } from "node:path";

/** How far a session sees the machine, narrowest first. */
export const SCOPES = ["chat-only", "folders", "machine"] as const;
export type Scope = (typeof SCOPES)[number];

/** What a session may do, narrowest first: only read; ask before changing, running or using the network; never ask. */
export const ACTIONS = ["read-only", "ask", "free"] as const;
export type Action = (typeof ACTIONS)[number];

/** What the machine's owner set for chats on this machine. */
export interface MachineAccess {
  scope: Scope;
  action: Action;
  /** Folders a session may use when the scope is `folders`. */
  folders: readonly string[];
  /** MCP servers of the machine, project, plugins or connectors that are switched on, by name. */
  mcp: readonly string[];
}

/** What one chat asks for; a missing field follows the machine. */
export interface ChatAccess {
  scope?: Scope;
  action?: Action;
  /** Narrower than the machine's folders: each must lie inside one of them. */
  folders?: readonly string[];
  /** Fewer MCP servers than the machine's. */
  mcp?: readonly string[];
  /** The one repo the chat is tied to on this machine. */
  repo?: string;
}

/** What an AI program can really hold; a level it cannot hold is never offered. */
export interface ProviderLimits {
  scopes: readonly Scope[];
  actions: readonly Action[];
}

export interface AccessContext {
  machine: MachineAccess;
  chat?: ChatAccess;
  /** The chat pushes its messages into a session, so a person is not there to answer every card. */
  pushesMessages?: boolean;
  provider: ProviderLimits;
  /** A command can be fenced in by the system (macOS sandbox). */
  sandboxAvailable: boolean;
  platform: NodeJS.Platform;
}

export interface EffectiveAccess {
  /** False when the AI cannot even hold the narrowest scope: the panel does not run. */
  runnable: boolean;
  scope: Scope;
  action: Action;
  folders: string[];
  mcp: string[];
  repo: string | undefined;
  /** The chat pushes its messages into the session (so its repo's settings are not loaded). */
  pushesMessages: boolean;
  /** Layers that made the result narrower than the machine's setting, for the label on the panel. */
  narrowedBy: string[];
}

const narrower = <T extends string>(order: readonly T[], a: T, b: T): T => (order.indexOf(a) <= order.indexOf(b) ? a : b);

/** Whether `path` is `dir` or lies inside it. */
export const within = (path: string, dir: string): boolean => {
  const rel = relative(resolve(dir), resolve(path));
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
};

/** The highest level of `order` that `allowed` holds at or below `level`; undefined when it holds none of them. */
function highestHeld<T extends string>(order: readonly T[], allowed: readonly T[], level: T): T | undefined {
  for (let i = order.indexOf(level); i >= 0; i--) {
    const candidate = order[i];
    if (candidate !== undefined && allowed.includes(candidate)) return candidate;
  }
  return undefined;
}

export function effectiveAccess(ctx: AccessContext): EffectiveAccess {
  const narrowedBy: string[] = [];
  const note = (layer: string, before: string, after: string): void => {
    if (before !== after && !narrowedBy.includes(layer)) narrowedBy.push(layer);
  };

  let scope: Scope = ctx.machine.scope;
  let action: Action = ctx.machine.action;

  if (ctx.chat?.scope) {
    const next = narrower(SCOPES, scope, ctx.chat.scope);
    note("chat", scope, next);
    scope = next;
  }
  if (ctx.chat?.action) {
    const next = narrower(ACTIONS, action, ctx.chat.action);
    note("chat", action, next);
    action = next;
  }

  const heldScope = highestHeld(SCOPES, ctx.provider.scopes, scope);
  if (heldScope === undefined) {
    return { runnable: false, scope: "chat-only", action: "read-only", folders: [], mcp: [], repo: undefined, pushesMessages: false, narrowedBy: ["provider"] };
  }
  note("provider", scope, heldScope);
  scope = heldScope;

  // Never asking only goes with the whole machine, on a system that can fence a command in, and with a person at the chat.
  if (action === "free") {
    const reasons: [string, boolean][] = [
      ["scope", scope !== "machine"],
      ["system", ctx.platform === "darwin" && !ctx.sandboxAvailable],
      ["push", ctx.pushesMessages === true],
    ];
    for (const [layer, applies] of reasons) {
      if (!applies) continue;
      note(layer, "free", "ask");
      action = "ask";
    }
  }
  // Only read: nothing else can be asked for.
  const heldAction = highestHeld(ACTIONS, ctx.provider.actions, action);
  if (heldAction === undefined) {
    return { runnable: false, scope: "chat-only", action: "read-only", folders: [], mcp: [], repo: undefined, pushesMessages: false, narrowedBy: ["provider"] };
  }
  note("provider", action, heldAction);
  action = heldAction;

  const folders =
    scope === "folders"
      ? (ctx.chat?.folders ?? ctx.machine.folders).filter((dir) => ctx.machine.folders.some((allowed) => within(dir, allowed)))
      : [];
  if (scope === "folders" && ctx.chat?.folders) note("chat", String(ctx.machine.folders.length), String(folders.length));

  // An outside MCP server is off in the narrowest scope and when the session may only read.
  const machineMcp = scope === "chat-only" || action === "read-only" ? [] : [...ctx.machine.mcp];
  const mcp = ctx.chat?.mcp ? machineMcp.filter((name) => ctx.chat?.mcp?.includes(name)) : machineMcp;
  if (ctx.chat?.mcp) note("chat", String(machineMcp.length), String(mcp.length));

  const repoAllowed =
    ctx.chat?.repo !== undefined && scope !== "chat-only" && (scope === "machine" || folders.some((dir) => within(ctx.chat?.repo ?? "", dir)));

  return { runnable: true, scope, action, folders, mcp, repo: repoAllowed ? ctx.chat?.repo : undefined, pushesMessages: ctx.pushesMessages === true, narrowedBy };
}
