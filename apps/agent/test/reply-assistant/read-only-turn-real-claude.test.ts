// The read-only turn with the real `claude` on this machine (opt in:
// TUNELO_REAL_CLAUDE=1), run by the turn's own code against the service's own
// MCP endpoint. Nothing real is behind it and nothing is spent: the API and
// the app MCP server are stand-ins, with a made-up key, user, home and config
// folder. claude looks for its sign-in in macOS's Keychain with `security`,
// found on PATH: the only thing on this run's PATH is a stand-in that finds
// nothing. Skipped everywhere else (CI has no claude).
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { McpHost } from "../../src/mcp/mcp-host.ts";
import { READ_ONLY_MAX_CALLS, readOnlyExposedNames } from "../../src/mcp/read-only-scope.ts";
import { RemoteProxy } from "../../src/mcp/remote-proxy.ts";
import { type SessionMcpHttp, serveSessionMcp } from "../../src/mcp/session-mcp-http.ts";
import { runAnalysisTurn } from "../../src/providers/claude/analysis-runner.ts";
import { TurnFailed } from "../../src/providers/claude/turn-failure.ts";
import { tempDir } from "../harness.ts";
import { type FakeAnthropicApi, type LoopbackServer, type ModelTurn, startFakeAnthropicApi } from "../support/fake-claude-backend.ts";
import { type FakeMcpApp, startFakeMcpApp } from "../support/fake-mcp-app.ts";

const REAL = process.env.TUNELO_REAL_CLAUDE === "1";
const BIN = process.env.TUNELO_REAL_CLAUDE_BIN ?? join(homedir(), ".local", "bin", "claude");
const OWN = (tool: string) => `mcp__tunelo__${tool}`;

describe.skipIf(!REAL)("the read-only turn with the real claude", () => {
	const open: LoopbackServer[] = [];
	let root: string;
	let app: FakeMcpApp;
	let host: McpHost;
	let served: SessionMcpHttp;

	beforeAll(async () => {
		app = await startFakeMcpApp();
		app.accepted.add("app-token");
		root = realpathSync(tempDir("real-claude-turn-"));
		const remote = new RemoteProxy({ endpoint: () => app.url, token: async () => "app-token", forget: async () => undefined, account: () => "a" });
		host = new McpHost(join(root, "host"), { remote });
		served = await serveSessionMcp(host, { dir: join(root, "host"), log: () => undefined, serverUrl: () => "wss://tunnel.example" });
	});
	afterAll(async () => {
		await served.close();
		host.endAll();
		await app.close();
	});
	beforeEach(() => {
		// Nothing of this machine's own Claude, nor of a Claude session this test runs in.
		for (const name of Object.keys(process.env)) if (/^(CLAUDE|ANTHROPIC|OTEL)/.test(name)) vi.stubEnv(name, undefined);
		const home = join(root, "home");
		const config = join(root, "claude-config");
		mkdirSync(home, { recursive: true });
		mkdirSync(config, { recursive: true });
		const bin = join(root, "bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "security"), "#!/bin/sh\nexit 44\n");
		chmodSync(join(bin, "security"), 0o755);
		const env = { PATH: bin, USER: "tunelo-test", HOME: home, CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: "made-up-key", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };
		for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
		app.calls.length = 0;
	});
	afterEach(() => {
		for (const server of open.splice(0)) server.close();
		vi.unstubAllEnvs();
	});

	async function turn(script: ModelTurn[]): Promise<{ api: FakeAnthropicApi; counted: number; ended: string }> {
		const api = await startFakeAnthropicApi(script);
		open.push(api);
		vi.stubEnv("ANTHROPIC_BASE_URL", api.url);
		const ticket = host.issueReadOnly("real claude");
		try {
			const ended = await runAnalysisTurn({
				bin: BIN, model: "sonnet", prompt: "go", mcpUrl: served.url, ticket, tools: readOnlyExposedNames(),
				scratchDir: join(root, "host", "scratch"), timeoutMs: 60_000, maxTurns: READ_ONLY_MAX_CALLS + 2,
			}).then(
				(answer) => answer.text,
				(err: unknown) => (err instanceof TurnFailed ? err.code : String(err)),
			);
			return { api, counted: host.readOnly.calls(ticket), ended };
		} finally {
			host.release(ticket);
		}
	}

	const everything = (api: FakeAnthropicApi) => api.requests.map((r) => r.body).join("\n");
	const toolsSent = (api: FakeAnthropicApi) => (JSON.parse(api.requests.find((r) => r.path === "/v1/messages")?.body ?? "{}") as { tools?: { name: string }[] }).tools?.map((t) => t.name) ?? [];

	test("is given tunelo's read tools only, and runs a Localman read with its headers masked", async () => {
		const { api, counted, ended } = await turn([{ tools: [{ name: OWN("localman_get_history_entry"), input: { id: "h1" } }] }, { text: "done" }]);
		expect(ended).toBe("done");
		expect(counted).toBe(1);
		expect(app.calls.map((c) => c.name)).toEqual(["get_history_entry"]);
		const given = toolsSent(api);
		expect(given).toContain(OWN("localman_get_history_entry"));
		// Claude Code's own reserved stub, deferred and never callable (its description says so); no tool of its own besides.
		// Claude Code's own reserved stub, deferred and never callable (its description says so); no other tool besides tunelo's.
		expect(given.filter((name) => !name.startsWith("mcp__tunelo__") && name !== "DeferredToolPlaceholder")).toEqual([]);
		expect(given.filter((name) => /send|create|save|remember|upsert/.test(name))).toEqual([]);
		expect(everything(api)).not.toContain("dXNlcjpwYXNz");
		expect(everything(api)).not.toContain("sid=secret");
	});

	test("a write tool, and a tool claude does not know, never run", async () => {
		const { api, counted, ended } = await turn([{ tools: [OWN("localman_send_request"), OWN("localman_create_collection_node"), OWN("chat_send_message"), "Bash"] }, { text: "done" }]);
		expect(ended).toBe("done");
		expect(counted).toBe(0);
		expect(app.calls).toEqual([]);
		expect(toolsSent(api)).not.toContain(OWN("localman_send_request"));
	});

	test("calls are bounded by the ticket's budget", async () => {
		const { counted, ended } = await turn([{ tools: Array.from({ length: READ_ONLY_MAX_CALLS + 4 }, () => OWN("localman_list_workspaces")) }, { text: "done" }]);
		expect(ended).toBe("done");
		expect(counted).toBe(READ_ONLY_MAX_CALLS);
		expect(app.calls).toHaveLength(READ_ONLY_MAX_CALLS);
	});

	test("nothing of claude's memory or instructions comes in", async () => {
		const note = "NOTE-FROM-ANOTHER-SESSION";
		const config = process.env.CLAUDE_CONFIG_DIR ?? "";
		const cwd = join(root, "host", "scratch", "empty");
		mkdirSync(cwd, { recursive: true });
		const memory = join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
		mkdirSync(memory, { recursive: true });
		for (const file of [join(memory, "MEMORY.md"), join(config, "CLAUDE.md"), join(root, "host", "CLAUDE.md"), join(cwd, "..", "CLAUDE.md")]) writeFileSync(file, `${note}\n`);
		const { api, ended } = await turn([{ text: "done" }]);
		expect(ended).toBe("done");
		expect(everything(api)).not.toContain(note);
	});
}, 120_000);
