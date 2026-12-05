// What the access levels of a Chat conversation's session mean for one tool call, decided before the tool runs (a hook's
// deny and ask hold under bypassPermissions and an allow rule). Pure: the Claude adapter calls it from its PreToolUse hook.
// Without a system sandbox the folder fence is a check of the paths a call names, not a guarantee: a command can still
// reach a folder through a program it runs, which is why the panel says so.
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { changesSomething } from "../mcp/groups.ts";
import { BROWSER_TOOLS } from "../remote-browser/browser-tools.ts";
import { canonicalPath, pathsIn } from "../safety/sensitive-paths.ts";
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
const REACH_TOOLS = new Set(["Bash", "BashOutput", "KillShell", "WebFetch", "WebSearch", "PowerShell", "Monitor"]);
/** Tools that search below a folder: what they may reach is the folder and everything under it. */
const SEARCH_TOOLS = new Set(["Grep", "Glob", "LS"]);
/** The only built-in tools that never change, run or reach out; read only lets exactly these go, so a tool added later is closed until named here. */
const READ_TOOLS = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead", "TodoWrite", "Skill", "Agent", "Task", "TaskOutput", "AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "ToolSearch", "TaskCreate", "TaskGet", "TaskUpdate", "TaskList", "TaskStop"]);

/** A file of the AI's own memory of a folder: reading it is ordinary, writing it is always asked (Q11). */
const MEMORY_FILE = /[\\/]\.claude[\\/]projects[\\/][^\\/]+[\\/]memory[\\/]/;

/** A word of a command that names a place: absolute, home, parent or a variable that holds one. */
const PLACE_WORD = /^(?:["'(=]*)((?:~|\$HOME|\$\{HOME\}|\/|\.\.(?=$|\/)|[A-Za-z]:[\\/])[^\s"'|;&<>)]*)/;

/** Whether `path` lies in `dir`, both as the file system sees them (links followed, case folded where it does not tell them apart). */
const inside = (path: string, dir: string): boolean => within(canonicalPath(path), canonicalPath(dir));

/** The part of a glob up to its first wildcard, cut back to a whole folder. */
function staticPrefix(pattern: string): string {
  const cut = pattern.search(/[*?[{]/);
  if (cut === -1) return pattern;
  const head = pattern.slice(0, cut);
  return head.slice(0, Math.max(head.lastIndexOf("/"), head.lastIndexOf("\\"), 0));
}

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

/** Every place a command may name; a relative path counts from the session's folder and from each folder the command moves to first. */
function placesOfCommand(command: string, cwd: string): string[] {
  const home = homedir();
  const moved = [...command.matchAll(/\bcd\s+["']?([^\s;&|"']+)/g)].flatMap((m) => (m[1] === undefined ? [] : placesIn(m[1], cwd).concat(pathsIn(m[1], { home, cwd }), isAbsolute(m[1]) || /^[~$%]/.test(m[1]) ? [] : [resolve(cwd, m[1])])));
  const bases = [cwd, ...moved];
  return [...placesIn(command, cwd), ...bases.flatMap((base) => pathsIn(command, { home, cwd: base })), ...moved];
}

/** Why this call is closed (`deny`) or must be asked on the device (`ask`) at this session's levels; undefined when it may go on. */
export function sessionGateDecision(toolName: string, input: Record<string, unknown>, gate: SessionGate): GateDecision | undefined {
  const own = toolName.startsWith(gate.ownMcpPrefix);
  const outside = toolName.startsWith("mcp__") && !own;
  const builtIn = !toolName.startsWith("mcp__");

  // Read only closes whatever is not a known read, including a tool this file has not heard of.
  if (gate.action === "read-only" && builtIn && !READ_TOOLS.has(toolName)) {
    return { decision: "deny", reason: "This chat's AI may only read: it cannot change a file, run a command or use the network." };
  }

  // Read only also closes tunelo's own write tools (send a message, save a note, open a tunnel, open the browser): they would ask on the device, but this level is for an AI that changes nothing. Remembering stays.
  if (gate.action === "read-only" && own && (changesSomething(toolName.slice(gate.ownMcpPrefix.length)) || (BROWSER_TOOLS as readonly string[]).includes(toolName.slice(gate.ownMcpPrefix.length)))) {
    return { decision: "deny", reason: "This chat's AI may only read: it cannot send, save or open anything through tunelo, the browser included." };
  }

  const named: string[] = [];
  for (const key of PATH_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value !== "") named.push(isAbsolute(value) ? value : resolve(gate.cwd, value));
  }
  // A search reaches everything under its root: the folder it names, or the session's own when it names none.
  const searchRoot = SEARCH_TOOLS.has(toolName) ? (named[0] ?? gate.cwd) : undefined;
  if (searchRoot !== undefined) {
    for (const key of ["pattern", "glob"] as const) {
      const value = input[key];
      // A Grep pattern is a regular expression, not a place; only a glob (and Glob's pattern) names one.
      if (typeof value !== "string" || value === "" || (toolName === "Grep" && key === "pattern")) continue;
      const prefix = staticPrefix(value.replace(/^~(?=[\\/]|$)/, homedir()));
      named.push(isAbsolute(prefix) ? prefix : resolve(searchRoot, prefix));
    }
  }
  for (const dir of gate.blocked) {
    if (named.some((p) => inside(p, dir))) return { decision: "deny", reason: "That folder is closed to a chat's AI session." };
    // A search from above a closed folder would read it too.
    if (searchRoot !== undefined && inside(dir, searchRoot)) {
      return { decision: "deny", reason: "A search that would reach a closed folder is closed to a chat's AI session." };
    }
  }
  const command = typeof input.command === "string" ? input.command : "";
  const commandPlaces = command === "" ? [] : placesOfCommand(command, gate.cwd);
  for (const dir of gate.blocked) {
    if (command !== "" && (command.includes(dir) || commandPlaces.some((p) => inside(p, dir)))) {
      return { decision: "deny", reason: "A command that names a closed folder is closed to a chat's AI session." };
    }
  }

  if (gate.scope !== "machine") {
    if (named.some((p) => !gate.dirs.some((dir) => inside(p, dir)))) {
      return { decision: "deny", reason: "That path is outside the folders this chat's AI may use on this machine." };
    }
    if (commandPlaces.some((p) => !gate.dirs.some((dir) => inside(p, dir)))) {
      return { decision: "deny", reason: "A command that names a place outside the folders this chat's AI may use is closed." };
    }
  }

  const changes = EDIT_TOOLS.has(toolName) || REACH_TOOLS.has(toolName) || (builtIn && !READ_TOOLS.has(toolName));
  if (gate.action === "free" && EDIT_TOOLS.has(toolName) && named.some((p) => MEMORY_FILE.test(p))) {
    return { decision: "ask", reason: "Writing the AI's memory of a folder is always asked about." };
  }
  // Asking is the floor: an allow rule, a skill's allowed-tools or the AI's bypass mode never skip the card (Q3, Q10).
  if (gate.action === "ask" && (changes || outside)) {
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
