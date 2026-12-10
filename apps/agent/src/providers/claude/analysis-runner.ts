// One read-only turn of `claude -p` (a metric board analysis, an intel check): no built-in tool
// (`--tools ""`: no Bash, Read, Write, web or tool search), no setting source
// (no project settings, hooks or CLAUDE.md), no auto memory, only tunelo's
// MCP over the service's loopback endpoint with a read-only ticket
// (`--strict-mcp-config`), and only the read tools allowed by exact name
// (`--allowedTools`; the dontAsk mode denies anything else). No slash
// command, no saved session; the account picked on the machine, from an empty
// private folder (always the same one, as claude keeps an entry per working
// folder); a hard timeout. The prompt goes on stdin; the answer comes back as
// Claude's JSON result.
//
// A turn that fails says so with a fixed code (turn-failure.ts).
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFile } from "@tunelo/client";
import { loopbackNoProxy, sessionMcpHttp } from "../../mcp/session-mcp-launch.ts";
import { SESSION_MCP_SERVER } from "../../mcp/session-mcp-server.ts";
import { claudeEnv } from "./accounts/account.ts";
import { killClaude, startClaude } from "./start-claude.ts";
import type { TurnFiles } from "./files-turn.ts";
import { TurnFailed } from "./turn-failure.ts";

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
	/** Where the turn's MCP config is written for the run (it names the ticket's variable, never the ticket). */
	scratchDir: string;
	timeoutMs: number;
	/** Claude's agentic turns. */
	maxTurns: number;
	/**
	 * Files the turn may also read (files-turn.ts); unset, it reads none, as every turn but the «Tình báo» bot's AI
	 * check. runAnalysisTurn ignores it: read-only-runners.ts sends such a turn to runFilesTurn.
	 */
	files?: TurnFiles;
}

export interface AnalysisAnswer {
	text: string;
	/** Claude's turns, as its result counts them. */
	turns: number;
}

/** The turn's MCP config: tunelo's endpoint only. */
export function analysisMcpConfig(tunelo: Record<string, unknown>): { mcpServers: Record<string, Record<string, unknown>> } {
	return { mcpServers: { [SESSION_MCP_SERVER]: tunelo } };
}

/** The arguments of the turn's claude. */
export function analysisArgs(model: string, mcpConfigPath: string, tools: readonly string[], maxTurns: number): string[] {
	return [
		"-p",
		"--tools", "",
		"--setting-sources", "",
		"--strict-mcp-config",
		"--mcp-config", mcpConfigPath,
		"--allowedTools", tools.map((tool) => `mcp__${SESSION_MCP_SERVER}__${tool}`).join(","),
		"--permission-mode", "dontAsk",
		"--max-turns", String(maxTurns),
		"--disable-slash-commands",
		"--no-session-persistence",
		"--output-format", "json",
		"--model", model,
	];
}

/** The environment this run adds: no memory of earlier sessions. */
export const ANALYSIS_ENV: Readonly<Record<string, string>> = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };

/** Claude's result as it prints it. */
function resultOf(stdout: string): unknown {
	try {
		return JSON.parse(stdout.trim());
	} catch {
		throw new TurnFailed("claude-output");
	}
}

/** The API refused the account or its rate, or failed on its own: what the turn asked has no part in it. */
function refused(status: unknown): boolean {
	return typeof status === "number" && ([401, 402, 403, 429].includes(status) || status >= 500);
}

/** Claude's result: its text, or the code of why the turn failed. */
export function answerOf(parsed: unknown): AnalysisAnswer {
	const r = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
	if (r.is_error === true && refused(r.api_error_status)) throw new TurnFailed("claude-refused");
	if (r.is_error === true || (typeof r.subtype === "string" && r.subtype !== "success")) {
		throw new TurnFailed("claude-error");
	}
	if (typeof r.result !== "string" || r.result.trim() === "") throw new TurnFailed("claude-empty");
	return { text: r.result, turns: typeof r.num_turns === "number" ? r.num_turns : 0 };
}

export async function runAnalysisTurn(turn: AnalysisTurn): Promise<AnalysisAnswer> {
	const http = sessionMcpHttp({ ticket: turn.ticket, url: turn.mcpUrl });
	if (!http) throw new TurnFailed("mcp-off");
	const cwd = join(turn.scratchDir, "empty");
	mkdirSync(cwd, { recursive: true, mode: 0o700 });
	const configPath = join(turn.scratchDir, `mcp-${randomBytes(8).toString("hex")}.json`);
	try {
		writePrivateFile(configPath, JSON.stringify(analysisMcpConfig(http.config)));
		const env = claudeEnv(turn.accountDir, { ...http.env, ...loopbackNoProxy(), ...ANALYSIS_ENV });
		const args = analysisArgs(turn.model, configPath, turn.tools, turn.maxTurns);
		return answerOf(resultOf(await runOnce(turn, args, cwd, env)));
	} finally {
		rmSync(configPath, { force: true });
	}
}

function runOnce(turn: Pick<AnalysisTurn, "bin" | "prompt" | "timeoutMs">, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
	return new Promise((resolve, reject) => {
		const claude = startClaude(turn.bin, args, cwd, env);
		const { child, stdin, stdout } = claude;
		let out = "";
		let done = false;
		const finish = (fn: () => void) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			fn();
		};
		const timer = setTimeout(() => {
			killClaude(claude);
			finish(() => reject(new TurnFailed("claude-timeout")));
		}, turn.timeoutMs);
		stdout.setEncoding("utf8").on("data", (chunk: string) => {
			if (out.length < MAX_OUTPUT_CHARS) out += chunk;
		});
		child.on("error", () => finish(() => reject(new TurnFailed("claude-start"))));
		child.on("close", () => {
			// A failed turn still prints its JSON result on stdout, whatever its exit code.
			finish(() => (out.trim() !== "" ? resolve(out) : reject(new TurnFailed("claude-exit"))));
		});
		stdin.end(turn.prompt);
	});
}
