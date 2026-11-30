// The guard of direct tools with the real `claude` on this machine (opt in:
// TUNELO_REAL_CLAUDE=1), run by the turn's own code against the service's own
// MCP endpoint. Nothing real is behind it and nothing is spent: the API and
// the direct MCP server are stand-ins, with a made-up key and a new home and
// config folder. A proxy in front of the service makes its hooks fail.
// Skipped everywhere else (CI has no claude).
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { McpHost } from "../../src/mcp/mcp-host.ts";
import { forgetSecrets, rememberSecret } from "../../src/mcp/redact.ts";
import { CALLS_SPENT, NOT_READ_ONLY, READ_ONLY_MAX_CALLS, READ_ONLY_RESULT_MAX_CHARS } from "../../src/mcp/read-only-scope.ts";
import { RemoteProxy } from "../../src/mcp/remote-proxy.ts";
import { type SessionMcpHttp, serveSessionMcp } from "../../src/mcp/session-mcp-http.ts";
import { TurnFailed, directToolNames, runAnalysisTurn } from "../../src/providers/claude/analysis-runner.ts";
import { tempDir } from "../harness.ts";
import { type FakeAnthropicApi, type FakeDirectMcp, type LoopbackServer, type ModelTurn, serveLoopback, startFakeAnthropicApi, startFakeDirectMcp } from "../support/fake-claude-backend.ts";
import { type FakeMcpApp, startFakeMcpApp } from "../support/fake-mcp-app.ts";

const REAL = process.env.TUNELO_REAL_CLAUDE === "1";
const BIN = process.env.TUNELO_REAL_CLAUDE_BIN ?? join(homedir(), ".local", "bin", "claude");
const SECRET = "made-up-secret-of-the-direct-server";
const TOOLS = ["list_hosts", "get_host", "delete_project"];
const LIST = "mcp__dash__list_hosts";

/** How the proxy breaks the hooks of one event: answers an error, cuts the connection, never answers, or everything stops. */
type Breakage = "error" | "cut" | "silent" | "service-gone";

describe.skipIf(!REAL)("direct tools with the real claude", () => {
	const open: LoopbackServer[] = [];
	let root: string;
	let app: FakeMcpApp;
	let host: McpHost;
	let served: SessionMcpHttp;

	beforeAll(async () => {
		app = await startFakeMcpApp();
		app.accepted.add("app-token");
		root = realpathSync(tempDir("real-claude-hooks-"));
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
		rememberSecret(SECRET);
		// Nothing of this machine's own Claude, nor of a Claude session this test runs in.
		for (const name of Object.keys(process.env)) if (/^(CLAUDE|ANTHROPIC|OTEL)/.test(name)) vi.stubEnv(name, undefined);
		const home = join(root, "home");
		const config = join(root, "claude-config");
		mkdirSync(home, { recursive: true });
		mkdirSync(config, { recursive: true });
		// claude looks for its sign-in in macOS's Keychain with `security`: here it finds nothing.
		const bin = join(root, "bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "security"), "#!/bin/sh\nexit 44\n");
		chmodSync(join(bin, "security"), 0o755);
		const env = { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, HOME: home, CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: "made-up-key", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };
		for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
	});
	afterEach(() => {
		for (const server of open.splice(0)) server.close();
		vi.unstubAllEnvs();
		forgetSecrets();
	});

	/** The service behind a proxy that breaks the hooks of `broken`'s events. */
	async function proxied(broken: Partial<Record<string, Breakage>>): Promise<string> {
		const proxy = await serveLoopback((req, body, res) => {
			const event = req.url === "/read-only-hook" ? (JSON.parse(body) as { hook_event_name: string }).hook_event_name : "";
			const how = broken[event];
			if (how === "error") return void res.writeHead(500).end();
			if (how === "cut") return void res.destroy();
			if (how === "silent") return;
			if (how === "service-gone") return proxy.close();
			const headers = { ...req.headers, host: `127.0.0.1:${served.port}` };
			const forward = http.request({ host: "127.0.0.1", port: served.port, path: req.url, method: req.method, headers }, (answer) => {
				res.writeHead(answer.statusCode ?? 500, answer.headers);
				answer.pipe(res);
			});
			forward.end(body);
		});
		open.push(proxy);
		return `${proxy.url}/mcp`;
	}

	interface Outcome {
		api: FakeAnthropicApi;
		direct: FakeDirectMcp;
		/** Tool calls counted for the ticket. */
		counted: number;
		/** The turn's answer, or its failure's code. */
		ended: string;
	}

	async function turn(script: ModelTurn[], result: object, broken: Partial<Record<string, Breakage>> = {}): Promise<Outcome> {
		const api = await startFakeAnthropicApi(script);
		const direct = await startFakeDirectMcp(TOOLS, result);
		open.push(api, direct);
		vi.stubEnv("ANTHROPIC_BASE_URL", api.url);
		const servers = [{ name: "dash", url: direct.url }];
		const ticket = host.issueReadOnly("real claude", undefined, directToolNames(servers));
		try {
			const ended = await runAnalysisTurn({
				bin: BIN, model: "sonnet", prompt: "go", mcpUrl: await proxied(broken), ticket, tools: ["chat_get_me", "chat_list_chats"],
				scratchDir: join(root, "host", "scratch"), timeoutMs: 60_000, direct: servers, maxTurns: 10,
			}).then(
				(answer) => answer.text,
				(err: unknown) => (err instanceof TurnFailed ? err.code : String(err)),
			);
			return { api, direct, counted: host.readOnly.calls(ticket), ended };
		} finally {
			host.release(ticket);
		}
	}

	const textResult = (text: string) => ({ content: [{ type: "text", text }] });
	const everything = (api: FakeAnthropicApi) => api.requests.map((r) => r.body).join("\n");
	const times = (text: string, part: string) => text.split(part).length - 1;
	const CALL: ModelTurn[] = [{ tools: [LIST] }, { text: "done" }];

	test.each([
		["short", textResult(`key ${SECRET}`)],
		["long enough for claude's own token count", textResult(`key ${SECRET} `.repeat(1300))],
		["longer than claude keeps in a conversation", textResult(`key ${SECRET} `.repeat(9000))],
		["structured", { content: [{ type: "text", text: "x" }], structuredContent: { key: `key ${SECRET}` } }],
	])("the model gets a %s answer filtered and cut, and no request holds it raw", async (_what, result) => {
		const { api, direct, ended } = await turn(CALL, result);
		expect(ended).toBe("done");
		expect(direct.calls).toEqual(["list_hosts"]);
		expect(everything(api)).not.toContain(SECRET);
		const last = JSON.parse(api.requests.at(-1)?.body ?? "{}") as { messages: { content: { type: string; content?: unknown }[] | string }[] };
		const results = last.messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((c) => c.type === "tool_result") : []));
		expect(results).toHaveLength(1);
		expect(JSON.stringify(results)).toContain("[hidden]");
		expect(JSON.stringify(results).length).toBeLessThan(READ_ONLY_RESULT_MAX_CHARS + 2_000);
	});

	test("calls made at the same time share one budget with tunelo's own tools", async () => {
		const { api, direct, counted, ended } = await turn([{ tools: ["mcp__tunelo__chat_list_chats", "mcp__tunelo__chat_list_chats", ...Array.from({ length: 120 }, () => LIST)] }, { text: "done" }], textResult("ok"));
		expect(ended).toBe("done");
		expect(counted).toBe(READ_ONLY_MAX_CALLS);
		const own = app.calls.splice(0).length;
		expect(own + direct.calls.length).toBe(READ_ONLY_MAX_CALLS);
		expect(times(api.requests.at(-1)?.body ?? "", CALLS_SPENT)).toBe(122 - READ_ONLY_MAX_CALLS);
	});

	test("a write tool, and a tool claude does not know, never run", async () => {
		const { api, direct, counted, ended } = await turn([{ tools: ["mcp__dash__delete_project", "Bash"] }, { text: "done" }], textResult("ok"));
		expect(ended).toBe("done");
		expect(direct.calls).toEqual([]);
		expect(counted).toBe(0);
		expect(api.requests.at(-1)?.body).toContain(NOT_READ_ONLY);
	});

	test.each(["error", "cut", "silent", "service-gone"] as const)("a call runs only with the first hook's answer (%s)", async (how) => {
		const { api, direct } = await turn(CALL, textResult(SECRET), { PreToolUse: how });
		expect(direct.calls).toEqual([]);
		expect(everything(api)).not.toContain(SECRET);
	});

	test.each([
		{ PostToolUse: "error" },
		{ PostToolUse: "cut" },
		{ PostToolUse: "silent" },
		{ PostToolUse: "service-gone" },
		{ PostToolUse: "error", PostToolBatch: "error" },
		{ PostToolUse: "cut", PostToolBatch: "cut" },
		{ PostToolUse: "silent", PostToolBatch: "silent" },
		{ PostToolUse: "error", PostToolBatch: "service-gone" },
	] satisfies Partial<Record<string, Breakage>>[])("a raw answer ends the turn when its filter fails (%j)", async (broken) => {
		const { api, direct, ended } = await turn(CALL, textResult(SECRET), broken);
		expect(direct.calls).toEqual(["list_hosts"]);
		expect(everything(api)).not.toContain(SECRET);
		expect(ended).toBe("unfiltered-answer");
	});

	test("an error answer, which no hook can change, reaches the model only when it needs no filtering", async () => {
		const secret = await turn(CALL, { isError: true, ...textResult(`failed with ${SECRET}`) });
		expect(secret.direct.calls).toEqual(["list_hosts"]);
		expect(everything(secret.api)).not.toContain(SECRET);
		expect(secret.ended).toBe("unfiltered-answer");
		const plain = await turn(CALL, { isError: true, ...textResult("no such host") });
		expect(plain.ended).toBe("done");
		expect(plain.api.requests.at(-1)?.body).toContain("no such host");
	});

	test("nothing of claude's memory or instructions comes in", async () => {
		const note = "NOTE-FROM-ANOTHER-SESSION";
		const config = process.env.CLAUDE_CONFIG_DIR ?? "";
		const cwd = join(root, "host", "scratch", "empty");
		mkdirSync(cwd, { recursive: true });
		const memory = join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
		mkdirSync(memory, { recursive: true });
		for (const file of [join(memory, "MEMORY.md"), join(config, "CLAUDE.md"), join(root, "host", "CLAUDE.md"), join(cwd, "..", "CLAUDE.md")]) writeFileSync(file, `${note}\n`);
		const { api, ended } = await turn([{ text: "done" }], textResult("ok"));
		expect(ended).toBe("done");
		expect(everything(api)).not.toContain(note);
	});
}, 120_000);
