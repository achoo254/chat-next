// A read-only turn of Claude that may also read files (the «Tình báo» bot's AI check, intel-triage/): Read, Grep and
// Glob only, inside the folders the owner lets AI use on this machine (the chat access settings' `folders`), never in
// a folder the owner closed (`blockedFolders`), a sensitive folder or a file that holds secrets by its name. Nothing
// else: no write, command, network, sub-agent or skill, and of tunelo's MCP only the read tools the turn names.
//
// It runs through the Agent SDK instead of `claude -p`, because the guard is the same PreToolUse hook a Chat
// conversation's read-only session runs (panelGuardHook: panel-guard.ts and session-gate.ts at scope "folders",
// action "read-only"), decided before each call and holding whatever rule or mode. A call the hook lets through
// that would still need a permission is refused (nobody is there to ask). Tool outputs pass the same secret filter
// as a session's. No setting source, no hook or skill command, no memory; the working folder is an empty private one
// outside every allowed folder, so a path must name an allowed folder to be read. The prompt goes in, the result
// comes back as Claude's result message; failures as fixed codes (turn-failure.ts).
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type HookCallback, type Options, type SDKMessage, query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { loopbackNoProxy, sessionMcpHttp } from "../../mcp/session-mcp-launch.ts";
import { SESSION_MCP_SERVER } from "../../mcp/session-mcp-server.ts";
import { claudeEnv } from "./accounts/account.ts";
import type { AnalysisAnswer, AnalysisTurn } from "./analysis-runner.ts";
import { ANALYSIS_ENV, answerOf } from "./analysis-runner.ts";
import { panelGuardHook, secretOutputHook } from "./index.ts";
import { TurnFailed } from "./turn-failure.ts";

/** The only built-in tools such a turn has. */
export const FILE_READ_TOOLS = ["Read", "Grep", "Glob"] as const;
/** Named to Claude as closed too, so a later default tool of the same kind cannot slip in. */
const CLOSED_TOOLS = ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash", "BashOutput", "KillShell", "PowerShell", "WebFetch", "WebSearch", "Task", "Agent", "Skill", "SlashCommand"];

export const NOT_A_FILE_READ = "This check may only read files in the folders the owner allowed and use the read tools it was given.";
export const NOBODY_TO_ASK = "Nobody is there to allow this: the check may only read.";

/** Where a turn may read: the allowed folders, the closed ones and the machine's sensitive-path check. */
export interface TurnFiles {
	dirs: readonly string[];
	blocked: readonly string[];
	isSensitive: (path: string) => boolean;
}

/**
 * The PreToolUse hook of such a turn: a tool it was not given is refused, then the guard of a Chat conversation's
 * read-only session decides (secret files, sensitive and closed folders, paths outside the allowed folders).
 */
export function filesTurnHook(files: TurnFiles, cwd: string, mcpTools: readonly string[]): HookCallback {
	const given = new Set<string>([...FILE_READ_TOOLS, ...mcpTools.map((t) => `mcp__${SESSION_MCP_SERVER}__${t}`)]);
	const guard = panelGuardHook({
		dir: cwd,
		isSensitive: files.isSensitive,
		chatAccess: { scope: "folders", action: "read-only", dirs: [...files.dirs], blocked: [...files.blocked], memoryOff: true },
	});
	return async (input, toolUseID, opts) => {
		if (input.hook_event_name !== "PreToolUse") return {};
		if (!given.has(input.tool_name)) {
			return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: NOT_A_FILE_READ } };
		}
		return guard(input, toolUseID, opts);
	};
}

/** The SDK options of such a turn (no secret: the ticket travels in `env`). */
export function filesTurnOptions(turn: AnalysisTurn, files: TurnFiles, cwd: string, env: NodeJS.ProcessEnv, abort: AbortController): Options {
	const http = sessionMcpHttp({ ticket: turn.ticket, url: turn.mcpUrl });
	if (!http) throw new TurnFailed("mcp-off");
	return {
		pathToClaudeCodeExecutable: turn.bin,
		cwd,
		settingSources: [],
		strictMcpConfig: true,
		mcpServers: { [SESSION_MCP_SERVER]: http.config as NonNullable<Options["mcpServers"]>[string] },
		tools: [...FILE_READ_TOOLS],
		allowedTools: [...FILE_READ_TOOLS, ...turn.tools.map((t) => `mcp__${SESSION_MCP_SERVER}__${t}`)],
		disallowedTools: [...CLOSED_TOOLS],
		additionalDirectories: [...files.dirs],
		permissionMode: "dontAsk",
		settings: { disableAllHooks: true, disableSkillShellExecution: true, autoMemoryEnabled: false },
		hooks: {
			PreToolUse: [{ hooks: [filesTurnHook(files, cwd, turn.tools)] }],
			PostToolUse: [{ hooks: [secretOutputHook] }],
		},
		canUseTool: async () => ({ behavior: "deny", message: NOBODY_TO_ASK }),
		maxTurns: turn.maxTurns,
		model: turn.model,
		env: { ...env, ...http.env, ...loopbackNoProxy(), ...ANALYSIS_ENV },
		abortController: abort,
	};
}

export type FilesQuery = (params: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>;

/** One such turn within `turn.timeoutMs`. */
export async function runFilesTurn(turn: AnalysisTurn, files: TurnFiles, queryFn: FilesQuery = (p) => sdkQuery(p)): Promise<AnalysisAnswer> {
	const cwd = join(turn.scratchDir, "empty");
	mkdirSync(cwd, { recursive: true, mode: 0o700 });
	const abort = new AbortController();
	const options = filesTurnOptions(turn, files, cwd, claudeEnv(turn.accountDir, {}), abort);
	let late = false;
	const timer = setTimeout(() => {
		late = true;
		abort.abort();
	}, turn.timeoutMs);
	try {
		for await (const msg of queryFn({ prompt: turn.prompt, options })) {
			if (msg.type === "result") return answerOf(msg);
		}
	} catch (err) {
		if (err instanceof TurnFailed) throw err;
		throw new TurnFailed(late ? "claude-timeout" : "claude-exit");
	} finally {
		clearTimeout(timer);
		// Ends claude when the loop stopped early (an answer, an error).
		abort.abort();
	}
	throw new TurnFailed(late ? "claude-timeout" : "claude-empty");
}
