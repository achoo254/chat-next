// One read-only turn of `claude -p` for the reply assistant: no built-in tool
// (`--tools ""`: no Bash, Read, Write or web), no setting source (no project
// settings, hooks or CLAUDE.md), only tunelo's MCP over the service's
// loopback endpoint with a read-only ticket (`--strict-mcp-config`), and only
// the read tools allowed by name (`--allowedTools`; anything else is denied,
// as print mode has nobody to ask). OneDash servers the manifest declares
// without a token are added to the same config as they are: claude reaches
// them with its own sign-in (OAuth done once in Claude Code, kept in the
// account's config folder), and only their tools of the fixed read list are
// allowed. Those calls do not pass tunelo's read-only ticket, so the turn
// also has `--max-turns`. No slash command, no saved session; the
// account picked on the machine, from the home folder; a hard timeout. The
// prompt goes on stdin; the answer comes back as Claude's JSON result. Before
// the run, the direct servers leave claude's needs-auth cache, which would
// otherwise skip a server that once refused even with a valid sign-in.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writePrivateFile } from "@tunelo/client";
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
	/** Where the turn's MCP config is written for the run (it names the ticket's variable, never the ticket). */
	scratchDir: string;
	timeoutMs: number;
	/** OneDash servers claude reaches itself with its own sign-in; none when unset. */
	direct?: readonly OnedashDirectSource[];
	/** Claude's agentic turns, a bound for the calls that do not pass the ticket. */
	maxTurns: number;
}

export interface AnalysisAnswer {
	text: string;
	/** Claude's turns, as its result counts them. */
	turns: number;
}

/** Every tool name the turn's claude may call: tunelo's read tools, and the read list of each direct server. */
export function allowedToolNames(tools: readonly string[], direct: readonly OnedashDirectSource[] = []): string[] {
	return [...tools.map((tool) => `mcp__${SESSION_MCP_SERVER}__${tool}`), ...direct.flatMap((server) => ONEDASH_READ_TOOLS.map((tool) => `mcp__${server.name}__${tool}`))];
}

/** The turn's MCP config: tunelo's endpoint, and each direct server as declared (no header: claude signs in itself). */
export function analysisMcpConfig(tunelo: Record<string, unknown>, direct: readonly OnedashDirectSource[] = []): { mcpServers: Record<string, Record<string, unknown>> } {
	const servers: Record<string, Record<string, unknown>> = { [SESSION_MCP_SERVER]: tunelo };
	for (const server of direct) if (server.name !== SESSION_MCP_SERVER) servers[server.name] = { type: "http", url: server.url };
	return { mcpServers: servers };
}

/** The arguments of the turn's claude. */
export function analysisArgs(model: string, mcpConfigPath: string, tools: readonly string[], direct: readonly OnedashDirectSource[] = [], maxTurns = 10): string[] {
	const allowed = allowedToolNames(tools, direct).join(",");
	return [
		"-p",
		"--tools", "",
		"--setting-sources", "",
		"--strict-mcp-config",
		"--mcp-config", mcpConfigPath,
		"--allowedTools", allowed,
		"--max-turns", String(maxTurns),
		"--disable-slash-commands",
		"--no-session-persistence",
		"--output-format", "json",
		"--model", model,
	];
}

/** Claude's JSON result: its text, or an error naming why the turn failed. */
export function answerOf(stdout: string): AnalysisAnswer {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout.trim());
	} catch {
		throw new Error("claude did not answer with its JSON result");
	}
	const r = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
	if (r.is_error === true || (typeof r.subtype === "string" && r.subtype !== "success")) {
		throw new Error(`claude ended the turn without an answer (${typeof r.subtype === "string" ? r.subtype : "error"})`);
	}
	if (typeof r.result !== "string" || r.result.trim() === "") throw new Error("claude answered nothing");
	return { text: r.result, turns: typeof r.num_turns === "number" ? r.num_turns : 0 };
}

export async function runAnalysisTurn(turn: AnalysisTurn): Promise<AnalysisAnswer> {
	const http = sessionMcpHttp({ ticket: turn.ticket, url: turn.mcpUrl });
	if (!http) throw new Error("tunelo's MCP endpoint is not running");
	mkdirSync(turn.scratchDir, { recursive: true, mode: 0o700 });
	const configPath = join(turn.scratchDir, `mcp-${randomBytes(8).toString("hex")}.json`);
	writePrivateFile(configPath, JSON.stringify(analysisMcpConfig(http.config, turn.direct)));
	try {
		const env = claudeEnv(turn.accountDir, { ...http.env, ...loopbackNoProxy() });
		// The config folder this claude runs with: a server it once cached as needing sign-in is tried again.
		forgetNeedsAuth(defaultClaudeHome(env), (turn.direct ?? []).map((server) => server.name));
		return answerOf(await runOnce(turn.bin, analysisArgs(turn.model, configPath, turn.tools, turn.direct, turn.maxTurns), env, turn.prompt, turn.timeoutMs));
	} finally {
		rmSync(configPath, { force: true });
	}
}

function runOnce(bin: string, args: string[], env: NodeJS.ProcessEnv, prompt: string, timeoutMs: number): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(bin, args, { cwd: homedir(), env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
		let out = "";
		let err = "";
		let done = false;
		const finish = (fn: () => void) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			fn();
		};
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			finish(() => reject(new Error("claude took too long")));
		}, timeoutMs);
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			if (out.length < MAX_OUTPUT_CHARS) out += chunk;
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			err = (err + chunk).slice(-4000);
		});
		child.on("error", (e) => finish(() => reject(e)));
		child.on("close", (code) => {
			finish(() => {
				// A failed turn still prints its JSON result on stdout: that says more than the exit code.
				if (out.trim() !== "") return resolve(out);
				const last = err.trim().split("\n").pop() ?? "";
				reject(new Error(last !== "" ? last : `claude exited with ${code ?? "a signal"}`));
			});
		});
		child.stdin.on("error", () => undefined);
		child.stdin.end(prompt);
	});
}
