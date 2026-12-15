// The turn of the «Tình báo» bot's AI check that may read files: Read, Grep and Glob only, inside the allowed
// folders, never a closed or sensitive folder or a secret file, under the PreToolUse guard of a Chat conversation's
// read-only session; nothing to write, run or fetch; nobody to ask. A turn without files keeps `claude -p`.
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookCallback, Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, test } from "vitest";
import { analysisArgs, type AnalysisTurn } from "../../src/providers/claude/analysis-runner.ts";
import { FILE_READ_TOOLS, type TurnFiles, filesTurnHook, filesTurnOptions, runFilesTurn } from "../../src/providers/claude/files-turn.ts";
import { TurnFailed } from "../../src/providers/claude/turn-failure.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "tunelo-files-turn-")));
const repo = join(root, "repo");
const closed = join(repo, "private");
const sensitive = join(root, "sensitive");
const outside = join(root, "elsewhere");
const scratch = join(root, "scratch");
for (const dir of [repo, closed, sensitive, outside, scratch]) mkdirSync(dir, { recursive: true });
const cwd = join(scratch, "empty");

const files: TurnFiles = { dirs: [repo, sensitive], blocked: [closed], isSensitive: (p) => p.startsWith(sensitive) };

const turn: AnalysisTurn = {
	bin: "/bin/claude",
	model: "sonnet",
	prompt: "PROMPT",
	mcpUrl: "http://127.0.0.1:1/mcp",
	ticket: "secret-ticket",
	tools: ["chat_search_messages"],
	scratchDir: scratch,
	timeoutMs: 5_000,
	maxTurns: 40,
};

async function decide(hook: HookCallback, tool: string, input: Record<string, unknown>): Promise<string> {
	const out = (await hook({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, permission_mode: "bypassPermissions" } as never, undefined, {
		signal: new AbortController().signal,
	})) as { hookSpecificOutput?: { permissionDecision?: string } };
	return out.hookSpecificOutput?.permissionDecision ?? "go on";
}

describe("a turn that reads files", () => {
	test("has Read, Grep and Glob only, writes, commands and the network closed, no setting source, nobody to ask", async () => {
		const o = filesTurnOptions(turn, files, cwd, {}, new AbortController());
		expect(o.tools).toEqual([...FILE_READ_TOOLS]);
		for (const closedTool of ["Write", "Edit", "Bash", "WebFetch", "WebSearch", "Task"]) expect(o.disallowedTools).toContain(closedTool);
		expect(o.allowedTools).toEqual(["Read", "Grep", "Glob", "mcp__tunelo__chat_search_messages"]);
		expect(o.settingSources).toEqual([]);
		expect(o.strictMcpConfig).toBe(true);
		expect(o.permissionMode).toBe("dontAsk");
		expect(o.additionalDirectories).toEqual([repo, sensitive]);
		expect(o.cwd).toBe(cwd);
		expect(o.settings).toMatchObject({ disableAllHooks: true, disableSkillShellExecution: true, autoMemoryEnabled: false });
		expect(o.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
		// The ticket travels in the environment, never in the MCP config.
		expect(JSON.stringify(o.mcpServers)).not.toContain("secret-ticket");
		expect(Object.values(o.env ?? {})).toContain("secret-ticket");
		const asked = await o.canUseTool?.("Read", { file_path: join(repo, "a.ts") }, { signal: new AbortController().signal, toolUseID: "t" } as never);
		expect(asked).toMatchObject({ behavior: "deny" });
	});

	test("its guard refuses every tool it was not given", async () => {
		const hook = filesTurnHook(files, cwd, turn.tools);
		for (const [tool, input] of [
			["Write", { file_path: join(repo, "a.ts"), content: "x" }],
			["Edit", { file_path: join(repo, "a.ts"), old_string: "a", new_string: "b" }],
			["Bash", { command: "ls" }],
			["WebFetch", { url: "https://example.test" }],
			["WebSearch", { query: "x" }],
			["Task", { prompt: "x" }],
			["mcp__tunelo__chat_send_message", { text: "x" }],
			["mcp__other__read", {}],
		] as const) {
			expect(await decide(hook, tool, input), tool).toBe("deny");
		}
		expect(await decide(hook, "mcp__tunelo__chat_search_messages", { query: "openssl" })).toBe("go on");
	});

	test("reads inside the allowed folders only, never a closed or sensitive folder or a secret file", async () => {
		const hook = filesTurnHook(files, cwd, turn.tools);
		expect(await decide(hook, "Read", { file_path: join(repo, "package.json") })).toBe("go on");
		expect(await decide(hook, "Grep", { pattern: "openssl", path: join(repo, "src") })).toBe("go on");
		expect(await decide(hook, "Glob", { pattern: "**/go.mod", path: join(repo, "src") })).toBe("go on");
		// As in a chat's session, a search from above a closed folder would read it too.
		expect(await decide(hook, "Grep", { pattern: "openssl", path: repo })).toBe("deny");
		// Outside the allowed folders.
		expect(await decide(hook, "Read", { file_path: join(outside, "notes.md") })).toBe("deny");
		expect(await decide(hook, "Read", { file_path: "/etc/passwd" })).toBe("deny");
		expect(await decide(hook, "Grep", { pattern: "x", path: outside })).toBe("deny");
		expect(await decide(hook, "Glob", { pattern: `${outside}/**/*` })).toBe("deny");
		expect(await decide(hook, "Read", { file_path: "../elsewhere/notes.md" })).toBe("deny");
		// A search with no folder starts in the empty working folder, which is no allowed folder.
		expect(await decide(hook, "Glob", { pattern: "**/*" })).toBe("deny");
		// A closed folder, or a search from above it.
		expect(await decide(hook, "Read", { file_path: join(closed, "a.txt") })).toBe("deny");
		expect(await decide(hook, "Grep", { pattern: "x", path: repo, glob: "private/**" })).toBe("deny");
		// A sensitive folder, even when allowed.
		expect(await decide(hook, "Read", { file_path: join(sensitive, "a.txt") })).toBe("deny");
		// Files that hold secrets by name.
		for (const secret of [".env", ".env.production", "id_rsa", "server.pem", "credentials.json", ".git/config"]) {
			expect(await decide(hook, "Read", { file_path: join(repo, secret) }), secret).toBe("deny");
		}
		expect(await decide(hook, "Glob", { pattern: "**/.env", path: repo })).toBe("deny");
		expect(await decide(hook, "Read", { file_path: join(repo, ".env.example") })).toBe("go on");
	});

	test("returns Claude's result, or a fixed code", async () => {
		let seen: Options | undefined;
		const reply = (messages: SDKMessage[]) => (p: { prompt: string; options: Options }) => {
			seen = p.options;
			return (async function* () {
				yield* messages;
			})();
		};
		const result = { type: "result", subtype: "success", is_error: false, result: '{"report":"ok"}', num_turns: 4 } as unknown as SDKMessage;
		expect(await runFilesTurn(turn, files, reply([result]))).toEqual({ text: '{"report":"ok"}', turns: 4 });
		expect(seen?.pathToClaudeCodeExecutable).toBe("/bin/claude");
		expect(seen?.abortController?.signal.aborted).toBe(true);
		await expect(runFilesTurn(turn, files, reply([]))).rejects.toEqual(new TurnFailed("claude-empty"));
		const failing = (): AsyncIterable<SDKMessage> => ({
			[Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error("spawn failed")) }),
		});
		await expect(runFilesTurn(turn, files, failing)).rejects.toEqual(new TurnFailed("claude-exit"));
		await expect(runFilesTurn({ ...turn, mcpUrl: "" }, files, reply([result]))).rejects.toEqual(new TurnFailed("mcp-off"));
	});

	test("a read-only turn without files is unchanged: `claude -p` with no built-in tool", () => {
		const args = analysisArgs("sonnet", "/tmp/mcp.json", ["chat_search_messages"], 10);
		expect(args[args.indexOf("--tools") + 1]).toBe("");
		expect(args).not.toContain("--add-dir");
	});
});
