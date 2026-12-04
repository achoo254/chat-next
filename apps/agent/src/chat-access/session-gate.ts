// What the access levels of a Chat conversation's session mean for one tool call, decided before the tool runs (a hook's
// deny and ask hold under bypassPermissions and an allow rule). Pure: the Claude adapter calls it from its PreToolUse hook.
// Without a system sandbox the folder fence is a check of the paths a call names, not a guarantee: a command can still
// reach a folder through a program it runs, which is why the panel says so.
import { isAbsolute, resolve } from "node:path";
import { type Action, type Scope, within } from "./effective-access.ts";

/** What a session may do, as the layers of effective-access.ts left it; `dirs` is every folder the scope lets it name. */
export interface SessionGate {
  scope: Scope;
  action: Action;
  /** The folders a call may name when the scope is not the whole machine (the chat's own folder included). */
  dirs: readonly string[];
  /** Folders closed whatever the scope: the owner's own additions to the ones every session is kept out of. */
  blocked: readonly string[];
  cwd: string;
  /** MCP server of tunelo's own, whose writes already go to the device for approval. */
  ownMcpPrefix: string;
}

export type GateDecision = { decision: "deny" | "ask"; reason: string };

const PATH_KEYS = ["file_path", "notebook_path", "path"] as const;
/** Tools that change a file. */
const EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
/** Tools that run a command or reach the network. */
const REACH_TOOLS = new Set(["Bash", "BashOutput", "KillShell", "WebFetch", "WebSearch"]);

/** A file of the AI's own memory of a folder: reading it is ordinary, writing it is always asked (Q11). */
const MEMORY_FILE = /[\\/]\.claude[\\/]projects[\\/][^\\/]+[\\/]memory[\\/]/;

/** A word of a command that names a place: absolute, home, parent or a variable that holds one. */
const PLACE_WORD = /^(?:["'(=]*)((?:~|\$HOME|\$\{HOME\}|\/|\.\.(?=$|\/)|[A-Za-z]:[\\/])[^\s"'|;&<>)]*)/;

function placesIn(command: string, cwd: string): string[] {
  const out: string[] = [];
  for (const word of command.split(/\s+/)) {
    const m = PLACE_WORD.exec(word);
    if (!m?.[1]) continue;
    const raw = m[1].replace(/^(?:~|\$HOME|\$\{HOME\})/, "/__home__");
    out.push(raw.startsWith("..") ? resolve(cwd, raw) : raw);
  }
  return out;
}

/** Why this call is closed (`deny`) or must be asked on the device (`ask`) at this session's levels; undefined when it may go on. */
export function sessionGateDecision(toolName: string, input: Record<string, unknown>, gate: SessionGate): GateDecision | undefined {
  const own = toolName.startsWith(gate.ownMcpPrefix);
  const outside = toolName.startsWith("mcp__") && !own;

  if (gate.action === "read-only" && (EDIT_TOOLS.has(toolName) || REACH_TOOLS.has(toolName))) {
    return { decision: "deny", reason: "This chat's AI may only read: it cannot change a file, run a command or use the network." };
  }

  const named: string[] = [];
  for (const key of PATH_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value !== "") named.push(isAbsolute(value) ? value : resolve(gate.cwd, value));
  }
  for (const dir of gate.blocked) {
    if (named.some((p) => within(p, dir))) return { decision: "deny", reason: "That folder is closed to a chat's AI session." };
  }
  const command = typeof input.command === "string" ? input.command : "";
  if (command !== "") {
    for (const dir of gate.blocked) {
      if (command.includes(dir)) return { decision: "deny", reason: "A command that names a closed folder is closed to a chat's AI session." };
    }
  }

  if (gate.scope !== "machine") {
    if (named.some((p) => !gate.dirs.some((dir) => within(p, dir)))) {
      return { decision: "deny", reason: "That path is outside the folders this chat's AI may use on this machine." };
    }
    if (command !== "" && placesIn(command, gate.cwd).some((p) => !gate.dirs.some((dir) => within(p, dir)))) {
      return { decision: "deny", reason: "A command that names a place outside the folders this chat's AI may use is closed." };
    }
  }

  if (gate.action === "free" && EDIT_TOOLS.has(toolName) && named.some((p) => MEMORY_FILE.test(p))) {
    return { decision: "ask", reason: "Writing the AI's memory of a folder is always asked about." };
  }
  // Asking is the floor: an allow rule, a skill's allowed-tools or the AI's bypass mode never skip the card (Q3, Q10).
  if (gate.action === "ask" && (EDIT_TOOLS.has(toolName) || REACH_TOOLS.has(toolName) || outside)) {
    return { decision: "ask", reason: "Asked on the device: this chat's AI asks before it changes, runs or uses the network." };
  }
  if (gate.action === "free" && outside) {
    return { decision: "ask", reason: "A server outside tunelo is asked about at every call." };
  }
  if (gate.action === "read-only" && outside) {
    return { decision: "deny", reason: "A server outside tunelo is off while this chat's AI may only read." };
  }
  return undefined;
}
