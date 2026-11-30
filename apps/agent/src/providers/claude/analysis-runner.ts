// One read-only turn of `claude -p` for the reply assistant: no built-in tool
// (`--tools ""`: no Bash, Read, Write or web), no setting source (no project
// settings, hooks or CLAUDE.md), no auto memory, only tunelo's MCP over the
// service's loopback endpoint with a read-only ticket
// (`--strict-mcp-config`), and only the read tools allowed by name
// (`--allowedTools`; the dontAsk mode denies anything else). OneDash servers
// the manifest declares without a token are added to the same config as they
// are: claude reaches them with its own sign-in (OAuth done once in Claude
// Code, kept per server name and address in the account's config folder,
// whatever the working folder). Their tools are not allowed by name: hooks
// passed to this run only allow, count and filter each call
// (mcp/read-only-hooks.ts). No slash command, no saved session; the account
// picked on the machine, from an empty private folder (always the same one,
// as claude keeps an entry per working folder); a hard timeout. The prompt
// goes on stdin; the answer comes back as Claude's JSON result. Before the
// run, the direct servers leave claude's needs-auth cache, which would
// otherwise skip a server that once refused even with a valid sign-in.
//
// A turn that fails says so with a fixed code, never with what claude wrote:
// that may quote the chat, and it ends up in the log.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFile } from "@tunelo/client";
import { guardedTurnEnv, readOnlyHookSettings } from "../../mcp/read-only-hooks.ts";
import { loopbackNoProxy, sessionMcpHttp } from "../../mcp/session-mcp-launch.ts";
import { SESSION_MCP_SERVER } from "../../mcp/session-mcp-server.ts";
import { ONEDASH_READ_TOOLS } from "../../mcp/work-facts/onedash-read-proxy.ts";
import type { OnedashDirectSource } from "../../mcp/work-facts/work-credentials.ts";
import { claudeEnv } from "./accounts/account.ts";
import { defaultClaudeHome } from "./accounts/paths.ts";
import { forgetNeedsAuth } from "./mcp-needs-auth-cache.ts";

const MAX_OUTPUT_CHARS = 256 * 1024;

export interface AnalysisTurn {
	/** The claude binary. */
	bin: string;
	/** The account picked on the machine (its config folder); unset for claude's own sign-in. */
	accountDir?: string;
	model: string;
	prompt: string;
	/** The service's MCP endpoint and the run's read-only ticket. */
	mcpUrl: string;
	ticket: string;
	/** The tools the turn may call, as tunelo's MCP names them (`chat_get_messages`). */
	tools: readonly string[];
	/** Where the turn's MCP config and hooks are written for the run (they name the ticket's variable, never the ticket). */
	scratchDir: string;
	timeoutMs: number;
	/** OneDash servers claude reaches itself with its own sign-in; none when unset. */
	direct?: readonly OnedashDirectSource[];
	/** Claude's agentic turns. */
	maxTurns: number;
}

export interface AnalysisAnswer {
	text: string;
	/** Claude's turns, as its result counts them. */
	turns: number;
}

/**
 * - "claude-timeout", "claude-start", "claude-exit", "claude-output",
 *   "claude-error", "claude-empty": what went wrong with claude;
 * - "unfiltered-answer": the hooks ended the turn, as a direct server's
 *   answer could not be filtered;
 * - "mcp-off": tunelo's MCP endpoint is not running.
 */
export type TurnFailure = "claude-timeout" | "claude-start" | "claude-exit" | "claude-output" | "claude-error" | "claude-empty" | "unfiltered-answer" | "mcp-off";

/** A turn without an answer; its message is the code alone. */
export class TurnFailed extends Error {
	constructor(readonly code: TurnFailure) {
		super(code);
	}
}

/** The tools of the direct servers the turn's hooks may allow, by claude's names for them: the read list of each server. */
export function directToolNames(direct: readonly OnedashDirectSource[]): string[] {
	return direct.flatMap((server) => ONEDASH_READ_TOOLS.map((tool) => `mcp__${server.name}__${tool}`));
}

/** The turn's MCP config: tunelo's endpoint, and each direct server as declared (no header: claude signs in itself). */
export function analysisMcpConfig(tunelo: Record<string, unknown>, direct: readonly OnedashDirectSource[] = []): { mcpServers: Record<string, Record<string, unknown>> } {
	const servers: Record<string, Record<string, unknown>> = { [SESSION_MCP_SERVER]: tunelo };
	for (const server of direct) if (server.name !== SESSION_MCP_SERVER) servers[server.name] = { type: "http", url: server.url };
	return { mcpServers: servers };
}

/** The arguments of the turn's claude; `settingsPath` holds its hooks, for a turn with direct servers. */
export function analysisArgs(model: string, mcpConfigPath: string, tools: readonly string[], maxTurns: number, settingsPath?: string): string[] {
	const allowed = tools.map((tool) => `mcp__${SESSION_MCP_SERVER}__${tool}`).join(",");
	return [
		"-p",
		"--tools", "",
		"--setting-sources", "",
		...(settingsPath ? ["--settings", settingsPath] : []),
		"--strict-mcp-config",
		"--mcp-config", mcpConfigPath,
		"--allowedTools", allowed,
		"--permission-mode", "dontAsk",
		"--max-turns", String(maxTurns),
		"--disable-slash-commands",
		"--no-session-persistence",
		"--output-format", "json",
		"--model", model,
	];
}

/** The environment this run adds: no memory of earlier sessions, and whole MCP answers for the hooks when it has them. */
export function analysisEnv(guarded: boolean): Record<string, string> {
	return { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ...(guarded ? guardedTurnEnv() : {}) };
}

/** Claude's JSON result: its text, or the code of why the turn failed. */
export function answerOf(stdout: string): AnalysisAnswer {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout.trim());
	} catch {
		throw new TurnFailed("claude-output");
	}
	const r = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
	// What claude reports when a hook ended the turn.
	if (r.terminal_reason === "hook_stopped") throw new TurnFailed("unfiltered-answer");
	if (r.is_error === true || (typeof r.subtype === "string" && r.subtype !== "success")) {
		throw new TurnFailed("claude-error");
	}
	if (typeof r.result !== "string" || r.result.trim() === "") throw new TurnFailed("claude-empty");
	return { text: r.result, turns: typeof r.num_turns === "number" ? r.num_turns : 0 };
}

export async function runAnalysisTurn(turn: AnalysisTurn): Promise<AnalysisAnswer> {
	const http = sessionMcpHttp({ ticket: turn.ticket, url: turn.mcpUrl });
	if (!http) throw new TurnFailed("mcp-off");
	const direct = turn.direct ?? [];
	const guarded = direct.length > 0;
	const cwd = join(turn.scratchDir, "empty");
	mkdirSync(cwd, { recursive: true, mode: 0o700 });
	const id = randomBytes(8).toString("hex");
	const configPath = join(turn.scratchDir, `mcp-${id}.json`);
	const settingsPath = join(turn.scratchDir, `hooks-${id}.json`);
	try {
		writePrivateFile(configPath, JSON.stringify(analysisMcpConfig(http.config, direct)));
		if (guarded) writePrivateFile(settingsPath, JSON.stringify(readOnlyHookSettings(turn.mcpUrl)));
		const env = claudeEnv(turn.accountDir, { ...http.env, ...loopbackNoProxy(), ...analysisEnv(guarded) });
		// The config folder this claude runs with: a server it once cached as needing sign-in is tried again.
		forgetNeedsAuth(defaultClaudeHome(env), direct.map((server) => server.name));
		const args = analysisArgs(turn.model, configPath, turn.tools, turn.maxTurns, guarded ? settingsPath : undefined);
		return answerOf(await runOnce(turn, args, cwd, env));
	} finally {
		rmSync(configPath, { force: true });
		rmSync(settingsPath, { force: true });
	}
}

function runOnce(turn: Pick<AnalysisTurn, "bin" | "prompt" | "timeoutMs">, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(turn.bin, args, { cwd, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
		let out = "";
		let done = false;
		const finish = (fn: () => void) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			fn();
		};
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			finish(() => reject(new TurnFailed("claude-timeout")));
		}, turn.timeoutMs);
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			if (out.length < MAX_OUTPUT_CHARS) out += chunk;
		});
		child.on("error", () => finish(() => reject(new TurnFailed("claude-start"))));
		child.on("close", () => {
			// A failed turn still prints its JSON result on stdout, whatever its exit code.
			finish(() => (out.trim() !== "" ? resolve(out) : reject(new TurnFailed("claude-exit"))));
		});
		child.stdin.on("error", () => undefined);
		child.stdin.end(turn.prompt);
	});
}
