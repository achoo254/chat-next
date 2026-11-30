// The guard of a reply analysis's AI turn that calls MCP servers itself:
// OneDash servers reached with Claude Code's own sign-in, whose calls and
// answers do not pass tunelo. The turn's claude runs these hooks, passed to
// that run only (`--settings` with a private file), as HTTP requests to the
// service's loopback endpoint with the turn's ticket. So there is no hook
// program to find or start on any system, the secrets to hide stay in this
// process, and one counter bounds tunelo's tools and the direct ones together.
//
// How it fails, checked against Claude Code 2.1.330 to 2.1.332:
// - PreToolUse: a direct tool is not in `--allowedTools` and the turn runs in
//   the dontAsk mode, so it runs only when this hook answers "allow". No
//   answer, an error or a late one denies the call. tunelo's own tools are
//   allowed by name and counted where they run (McpHost.callReadOnly).
// - PostToolUse replaces a direct tool's answer (`updatedToolOutput`) with its
//   filtered text. When this hook fails, Claude Code keeps the raw answer,
//   even with `onFailure: "block"`; and it does not run at all for a tool
//   that answers with an error (PostToolUseFailure cannot replace it).
// - PostToolBatch therefore checks, before the model hears any answer, what
//   the model is about to get: every direct answer must be one this guard
//   filtered, or text filtering would not change (a short error). Otherwise
//   the turn ends there. `onFailure: "block"` ends it too when this hook
//   fails, and so when the service is gone.
// - ToolSearch, the one built-in tool, loads the schemas of direct tools. It
//   can load every tool at once (a large or negative max_results, many names,
//   a short name that fits every server), so PreToolUse takes a whole
//   max_results of at most READ_ONLY_SEARCH_TOOLS, or that many full names
//   the turn may call, and counts each search. PostToolBatch lets through
//   only that many references to tools the turn may call, or text that needs
//   no filtering. The schemas themselves, and what a
//   server says about itself as it connects (its instructions), come as the
//   server wrote them: no hook sees them. What a server that fails to connect
//   says never comes: the prompt waits for every server (gated-run.ts).
// The environment (guardedTurnEnv) keeps Claude Code from sending a long raw
// answer to its token count, or writing it to a file, before the hooks see it.
import { SESSION_MCP_SERVER } from "./session-mcp-server.ts";
import { HTTP_TICKET_ENV } from "./session-tickets.ts";
import { CALLS_SPENT, NOT_READ_ONLY, READ_ONLY_MAX_SEARCHES, READ_ONLY_RESULT_MAX_CHARS, READ_ONLY_SEARCH_TOOLS, type ReadOnlyRuns, cutText, readOnlyExposedNames } from "./read-only-scope.ts";
import { redact } from "./redact.ts";

export const READ_ONLY_HOOK_PATH = "/read-only-hook";
/** The first Claude Code the hooks above were checked with; an older one gets no direct server. */
export const MIN_GUARDED_CLAUDE_VERSION = "2.1.330";
/** Seconds; far above what the service needs, and bounded by the turn's own timeout. */
const HOOK_TIMEOUT_S = 10;
/** Claude Code's tool that loads other tools' schemas. */
export const TOOL_SEARCH = "ToolSearch";
export const SEARCH_TOO_WIDE = `Load at most ${READ_ONLY_SEARCH_TOOLS} tools in one search: "select:" with full tool names of the list, or keywords with max_results from 1 to ${READ_ONLY_SEARCH_TOOLS}.`;
export const SEARCHES_SPENT = `This analysis has used its ${READ_ONLY_MAX_SEARCHES} searches: use the tools already loaded.`;
const OWN_PREFIX = `mcp__${SESSION_MCP_SERVER}__`;
const OWN_TOOLS: ReadonlySet<string> = new Set(readOnlyExposedNames().map((name) => `${OWN_PREFIX}${name}`));

type HookAnswer = Record<string, unknown>;

const STOP: HookAnswer = { continue: false, stopReason: "tunelo could not filter a tool's answer" };
const deny = (reason: string): HookAnswer => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

/** The settings of a guarded turn's claude: its hooks, naming the ticket's variable, never the ticket. */
export function readOnlyHookSettings(mcpUrl: string): { hooks: Record<string, unknown> } {
	const hook = {
		type: "http",
		url: new URL(READ_ONLY_HOOK_PATH, mcpUrl).toString(),
		headers: { Authorization: `Bearer \${${HTTP_TICKET_ENV}}` },
		allowedEnvVars: [HTTP_TICKET_ENV],
		timeout: HOOK_TIMEOUT_S,
		onFailure: "block",
	};
	const everyTool = [{ matcher: "*", hooks: [hook] }];
	return { hooks: { PreToolUse: everyTool, PostToolUse: everyTool, PostToolBatch: [{ hooks: [hook] }] } };
}

/**
 * A guarded turn's environment: every MCP answer stays whole for the hooks.
 * Past its default limit, Claude Code would first send the raw answer to the
 * API's token count, then write it to a file. Tools are loaded on demand,
 * and servers connected to rather than read from a cache of their tools
 * (which never counts as connected, gated-run.ts), whatever the machine's
 * own setting.
 */
export function guardedTurnEnv(): Record<string, string> {
	return { MAX_MCP_OUTPUT_TOKENS: "100000000", ENABLE_MCP_LARGE_OUTPUT_FILES: "false", ENABLE_TOOL_SEARCH: "true", MCP_DISCOVERY_CACHE: "false" };
}

function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** A tool's answer as text; undefined when some of it is not text (an image). */
function textOf(response: unknown): string | undefined {
	if (typeof response === "string") return response;
	if (!Array.isArray(response)) return undefined;
	const texts = response.map((block) => record(block)).map((block) => (block.type === "text" && typeof block.text === "string" ? block.text : undefined));
	return texts.every((text) => text !== undefined) ? texts.join("\n") : undefined;
}

const ALLOW: HookAnswer = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } };

/** The search can load at most READ_ONLY_SEARCH_TOOLS tools. */
function isNarrowSearch(runs: ReadOnlyRuns, ticket: string, input: Record<string, unknown>): boolean {
	const { query, max_results: max = READ_ONLY_SEARCH_TOOLS } = input;
	if (typeof query !== "string" || typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > READ_ONLY_SEARCH_TOOLS) return false;
	const select = /^\s*select\s*:(.*)$/is.exec(query);
	if (!select) return true;
	const names = (select[1] ?? "").split(",").map((name) => name.trim());
	return names.length <= READ_ONLY_SEARCH_TOOLS && names.every((name) => OWN_TOOLS.has(name) || runs.allowsDirect(ticket, name));
}

function beforeSearch(runs: ReadOnlyRuns, ticket: string, input: Record<string, unknown>): HookAnswer {
	if (!isNarrowSearch(runs, ticket, input)) return deny(SEARCH_TOO_WIDE);
	return runs.takeSearch(ticket) ? ALLOW : deny(SEARCHES_SPENT);
}

function beforeTool(runs: ReadOnlyRuns, ticket: string, tool: string, input: Record<string, unknown>): HookAnswer {
	if (OWN_TOOLS.has(tool)) return {};
	if (tool === TOOL_SEARCH) return beforeSearch(runs, ticket, input);
	if (!runs.allowsDirect(ticket, tool)) return deny(NOT_READ_ONLY);
	if (!runs.take(ticket)) return deny(CALLS_SPENT);
	return ALLOW;
}

function afterTool(runs: ReadOnlyRuns, ticket: string, tool: string, response: unknown): HookAnswer {
	// A search's answer is references, which the batch checks: there is no text to filter.
	if (OWN_TOOLS.has(tool) || tool === TOOL_SEARCH) return {};
	const text = textOf(response);
	const filtered = text === undefined ? "(this answer is not text, so it was left out)" : cutText(redact(text));
	runs.keepFiltered(ticket, filtered);
	return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: filtered } };
}

/** Only references to tools the turn may call, no more than one search may load. */
function isSafeReferences(runs: ReadOnlyRuns, ticket: string, response: unknown): boolean {
	if (!Array.isArray(response) || response.length > READ_ONLY_SEARCH_TOOLS) return false;
	return response.map(record).every(({ type, tool_name: name, ...rest }) => {
		if (type !== "tool_reference" || typeof name !== "string" || Object.keys(rest).length > 0) return false;
		return OWN_TOOLS.has(name) || runs.allowsDirect(ticket, name);
	});
}

/** Every direct answer the model is about to get is filtered, or needs no filtering; a search's is safe references. */
function safeBatch(runs: ReadOnlyRuns, ticket: string, calls: unknown): boolean {
	if (!Array.isArray(calls)) return false;
	return calls.map(record).every((call) => {
		if (typeof call.tool_name === "string" && OWN_TOOLS.has(call.tool_name)) return true;
		if (call.tool_name === TOOL_SEARCH && isSafeReferences(runs, ticket, call.tool_response)) return true;
		const text = textOf(call.tool_response);
		if (text === undefined) return false;
		return runs.wasFiltered(ticket, text) || (text.length <= READ_ONLY_RESULT_MAX_CHARS && redact(text) === text);
	});
}

/** The answer to one hook request (its JSON input) of the turn holding `ticket`; an unreadable one, or any error, stops the turn. */
export function readOnlyHookAnswer(runs: ReadOnlyRuns, ticket: string, input: string): HookAnswer {
	try {
		const event = record(JSON.parse(input));
		const tool = typeof event.tool_name === "string" ? event.tool_name : "";
		switch (event.hook_event_name) {
			case "PreToolUse":
				return beforeTool(runs, ticket, tool, record(event.tool_input));
			case "PostToolUse":
				return afterTool(runs, ticket, tool, event.tool_response);
			case "PostToolBatch":
				return safeBatch(runs, ticket, event.tool_calls) ? {} : STOP;
			default:
				return STOP;
		}
	} catch {
		return STOP;
	}
}
