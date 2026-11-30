// The guard of direct tools with the real `claude` on this machine (opt in:
// TUNELO_REAL_CLAUDE=1), run by the turn's own code against the service's own
// MCP endpoint. Nothing real is behind it and nothing is spent: the API and
// the direct MCP servers are stand-ins, with a made-up key, user, home and
// config folder. claude looks for its sign-in in macOS's Keychain with
// `security`, found on PATH: the only thing on this run's PATH is a stand-in
// that finds nothing. A proxy in front of the service makes its hooks fail.
// Skipped everywhere else (CI has no claude).
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { SEARCHES_SPENT, SEARCH_TOO_WIDE } from "../../src/mcp/read-only-hooks.ts";
import { McpHost } from "../../src/mcp/mcp-host.ts";
import { forgetSecrets, rememberSecret } from "../../src/mcp/redact.ts";
import { CALLS_SPENT, NOT_READ_ONLY, READ_ONLY_MAX_CALLS, READ_ONLY_MAX_SEARCHES, READ_ONLY_SEARCH_TOOLS, READ_ONLY_RESULT_MAX_CHARS } from "../../src/mcp/read-only-scope.ts";
import { RemoteProxy } from "../../src/mcp/remote-proxy.ts";
import { type SessionMcpHttp, serveSessionMcp } from "../../src/mcp/session-mcp-http.ts";
import { ONEDASH_READ_TOOLS } from "../../src/mcp/work-facts/onedash-read-proxy.ts";
import { directToolNames, runAnalysisTurn } from "../../src/providers/claude/analysis-runner.ts";
import { ServersUnavailable } from "../../src/providers/claude/gated-run.ts";
import { TurnFailed } from "../../src/providers/claude/turn-failure.ts";
import { tempDir } from "../harness.ts";
import { type FakeAnthropicApi, type FakeDirectMcp, type LoopbackServer, type ModelTurn, realisticTools, serveLoopback, startFakeAnthropicApi, startFakeDirectMcp } from "../support/fake-claude-backend.ts";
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
		const bin = join(root, "bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "security"), "#!/bin/sh\nexit 44\n");
		chmodSync(join(bin, "security"), 0o755);
		const env = { PATH: bin, USER: "tunelo-test", HOME: home, CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: "made-up-key", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };
		for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
	});
	afterEach(() => {
		for (const server of open.splice(0)) server.close();
		vi.unstubAllEnvs();
		forgetSecrets();
	});

	/** The service behind a proxy that breaks the hooks of `broken`'s events for calls of LIST; the search before them works. */
	async function proxied(broken: Partial<Record<string, Breakage>>): Promise<string> {
		const proxy = await serveLoopback((req, body, res) => {
			const event = req.url === "/read-only-hook" ? (JSON.parse(body) as { hook_event_name: string; tool_name?: string; tool_calls?: { tool_name: string }[] }) : undefined;
			const ofList = event?.tool_name === LIST || event?.tool_calls?.some((call) => call.tool_name === LIST);
			const how = event && ofList ? broken[event.hook_event_name] : undefined;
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
		return runWith(api, direct, [{ name: "dash", url: direct.url }], broken);
	}

	async function runWith(api: FakeAnthropicApi, direct: FakeDirectMcp, servers: { name: string; url: string }[], broken: Partial<Record<string, Breakage>> = {}): Promise<Outcome> {
		vi.stubEnv("ANTHROPIC_BASE_URL", api.url);
		const ticket = host.issueReadOnly("real claude", undefined, directToolNames(servers));
		try {
			const ended = await runAnalysisTurn({
				bin: BIN, model: "sonnet", prompt: "go", mcpUrl: await proxied(broken), ticket, tools: ["chat_get_me", "chat_list_chats"],
				scratchDir: join(root, "host", "scratch"), timeoutMs: 60_000, direct: servers, maxTurns: 13, connectTimeoutMs: 4_000,
			}).then(
				(answer) => answer.text,
				(err: unknown) => {
					if (err instanceof ServersUnavailable) return `not connected: ${err.servers.join(", ")}`;
					return err instanceof TurnFailed ? err.code : String(err);
				},
			);
			return { api, direct, counted: host.readOnly.calls(ticket), ended };
		} finally {
			host.release(ticket);
		}
	}

	const textResult = (text: string) => ({ content: [{ type: "text", text }] });
	const everything = (api: FakeAnthropicApi) => api.requests.map((r) => r.body).join("\n");
	const times = (text: string, part: string) => text.split(part).length - 1;
	const search = (query: string, max_results?: number) => ({ name: "ToolSearch", input: { query, ...(max_results === undefined ? {} : { max_results }) } });
	const LOAD: ModelTurn = { tools: [search(`select:${LIST}`)] };
	const CALL: ModelTurn[] = [LOAD, { tools: [LIST] }, { text: "done" }];
	interface SentBody {
		tools: { name: string; defer_loading?: boolean }[];
		messages: { content: { type: string; content?: unknown }[] | string }[];
	}
	const sent = (api: FakeAnthropicApi, i: number) => JSON.parse(api.requests.at(i)?.body ?? "{}") as SentBody;
	const resultsIn = (body: SentBody) => body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((c) => c.type === "tool_result") : []));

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
		const results = resultsIn(sent(api, -1));
		expect(results).toHaveLength(2);
		expect(JSON.stringify(results)).toContain("[hidden]");
		expect(JSON.stringify(results).length).toBeLessThan(READ_ONLY_RESULT_MAX_CHARS + 2_000);
	});

	test("calls made at the same time share one budget with tunelo's own tools", async () => {
		const { api, direct, counted, ended } = await turn([LOAD, { tools: ["mcp__tunelo__chat_list_chats", "mcp__tunelo__chat_list_chats", ...Array.from({ length: 120 }, () => LIST)] }, { text: "done" }], textResult("ok"));
		expect(ended).toBe("done");
		expect(counted).toBe(READ_ONLY_MAX_CALLS);
		const own = app.calls.splice(0).length;
		expect(own + direct.calls.length).toBe(READ_ONLY_MAX_CALLS);
		expect(times(api.requests.at(-1)?.body ?? "", CALLS_SPENT)).toBe(122 - READ_ONLY_MAX_CALLS);
	});

	test("a write tool, and a tool claude does not know, never run", async () => {
		const { api, direct, counted, ended } = await turn([LOAD, { tools: ["mcp__dash__delete_project", "Bash"] }, { text: "done" }], textResult("ok"));
		expect(ended).toBe("done");
		expect(direct.calls).toEqual([]);
		expect(counted).toBe(0);
		// claude was not even given them: it has no such tool.
		expect(everything(api)).not.toContain(NOT_READ_ONLY);
		expect(times(api.requests.at(-1)?.body ?? "", "No such tool available")).toBe(2);
		expect(sent(api, 0).tools.map((t) => t.name)).not.toContain("mcp__dash__delete_project");
	});

	test.each(["error", "cut", "silent", "service-gone"] as const)("a call runs only with the first hook's answer (%s)", async (how) => {
		const { api, direct } = await turn(CALL, textResult(SECRET), { PreToolUse: how });
		expect(direct.calls).toEqual([]);
		// The search before it worked: the call itself was asked about.
		expect(sent(api, 1).tools.map((t) => t.name)).toContain(LIST);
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

	/** The planned setup: three user servers of 300 tools and three admin servers of 110. */
	async function planned(script: ModelTurn[], answer: object = textResult("ok")): Promise<Outcome & { all: FakeDirectMcp[] }> {
		const api = await startFakeAnthropicApi(script);
		open.push(api);
		const user = ONEDASH_READ_TOOLS.filter((name) => !name.startsWith("admin_"));
		const servers: { name: string; url: string }[] = [];
		const all: FakeDirectMcp[] = [];
		for (const name of ["dash-a", "dash-b", "dash-c", "dash-a-admin", "dash-b-admin", "dash-c-admin"]) {
			const tools = name.endsWith("admin") ? realisticTools(ONEDASH_READ_TOOLS, 110) : realisticTools(user, 300);
			const direct = await startFakeDirectMcp(tools, answer);
			open.push(direct);
			all.push(direct);
			servers.push({ name, url: direct.url });
		}
		const [first] = all;
		if (!first) throw new Error("no server");
		return { ...(await runWith(api, first, servers)), all };
	}
	const FIRST = "mcp__dash-a__list_hosts";

	test("at the size of the real servers, the first request holds the read tools by name only", async () => {
		const { api, ended } = await planned([{ text: "done" }]);
		expect(ended).toBe("done");
		const body = api.requests[0]?.body ?? "";
		const { tools } = sent(api, 0);
		expect(tools.filter((t) => t.name.startsWith("mcp__dash"))).toEqual([]);
		// tunelo's own tools are there at once.
		expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["ToolSearch", "mcp__tunelo__chat_list_chats"]));
		expect(Buffer.byteLength(body)).toBeLessThan(40_000);
		expect(body).toContain(FIRST);
		expect(body).toContain("mcp__dash-c-admin__admin_find_host");
		expect(body).not.toContain("_thing_");
	});

	test("a tool is found, loaded and called; no other tool can be", async () => {
		const { api, ended, all } = await planned([
			{ tools: [search(`select:${FIRST}`)] },
			{ tools: [search("delete thing")] },
			{ tools: [FIRST, "mcp__dash-a__delete_thing_2"] },
			{ text: "done" },
		], textResult(`key ${SECRET}`));
		expect(ended).toBe("done");
		expect(all.map((server) => server.calls)).toEqual([["list_hosts"], [], [], [], [], []]);
		expect(sent(api, 1).tools.map((t) => t.name)).toContain(FIRST);
		expect(everything(api)).not.toContain("_thing_0");
		expect(everything(api)).not.toContain(SECRET);
	});

	test("the widest searches add a bounded amount, and others load nothing", async () => {
		const everyServer = "select:list_hosts";
		const wide = [search("host", 500), search("host", -5), search(everyServer), search(`select:${directToolNames([{ name: "dash-a", url: "" }]).join(",")}`)];
		const narrow = Array.from({ length: READ_ONLY_MAX_SEARCHES + 1 }, (_, i) => search(["metrics", "admin", "storage", "cloud"][i] ?? "", READ_ONLY_SEARCH_TOOLS));
		const { api, ended } = await planned([{ tools: wide }, { tools: narrow }, { text: "done" }]);
		expect(ended).toBe("done");
		const loaded = (i: number) => sent(api, i).tools.filter((t) => t.name.startsWith("mcp__dash")).length;
		const size = (i: number) => Buffer.byteLength(api.requests.at(i)?.body ?? "");
		expect(loaded(1)).toBe(0);
		expect(resultsIn(sent(api, 1)).filter((r) => JSON.stringify(r).includes(SEARCH_TOO_WIDE.slice(0, 30)))).toHaveLength(wide.length);
		expect(JSON.stringify(resultsIn(sent(api, 2)))).toContain(SEARCHES_SPENT);
		expect(loaded(2)).toBeGreaterThan(0);
		expect(loaded(2)).toBeLessThanOrEqual(READ_ONLY_MAX_SEARCHES * READ_ONLY_SEARCH_TOOLS);
		expect(size(2)).toBeLessThan(180_000);
	});

	test("searching without end is bounded by the turns", async () => {
		const { api, direct, ended } = await turn([LOAD], textResult("ok"));
		expect(ended).toBe("claude-error");
		expect(direct.calls).toEqual([]);
		expect(api.requests).toHaveLength(13);
	});

	test.each([
		[400, "prompt is too long: 400000 tokens > 200000 maximum", "claude-error"],
		[429, "limit", "claude-refused"],
		[401, "invalid x-api-key", "claude-refused"],
	] as const)("an API refusal is told apart (%i)", async (status, message, code) => {
		const { api, ended } = await turn([{ status, message }], textResult("ok"));
		expect(ended).toBe(code);
		expect(api.requests.filter((r) => r.path === "/v1/messages").length).toBeLessThanOrEqual(2);
	});

	test.each([
		["fails with a body", (res: http.ServerResponse) => res.writeHead(500).end(`boom ${SECRET}`)],
		["needs sign-in", (res: http.ServerResponse) => res.writeHead(401, { "www-authenticate": "Bearer" }).end()],
		["never answers", () => undefined],
	] as const)("nothing is sent while a server %s, and it is named", async (_how, answer) => {
		const api = await startFakeAnthropicApi([{ text: "done" }]);
		const good = await startFakeDirectMcp(TOOLS, textResult("ok"));
		const bad = await serveLoopback((_req, _body, res) => void answer(res));
		open.push(api, good, bad);
		const { ended } = await runWith(api, good, [{ name: "good", url: good.url }, { name: "bad", url: `${bad.url}/mcp` }]);
		expect(ended).toBe("not connected: bad");
		expect(api.requests).toEqual([]);
	});

	test("a server that fails in the middle of the turn reaches the model only as a checked answer", async () => {
		for (const secret of [true, false]) {
			const api = await startFakeAnthropicApi([LOAD, { tools: [LIST] }, { tools: [search("dash host")] }, { text: "done" }]);
			const inner = await startFakeDirectMcp(TOOLS, textResult("ok"));
			const body = secret ? `dropped ${SECRET}` : "dropped";
			let dead = false;
			const drops = await serveLoopback((req, sentBody, res) => {
				dead ||= sentBody.includes('"tools/call"');
				if (dead) return void res.writeHead(500).end(body);
				void fetch(inner.url, { method: req.method ?? "POST", headers: { "content-type": "application/json" }, ...(sentBody === "" ? {} : { body: sentBody }) }).then(async (answer) => {
					res.writeHead(answer.status, { "content-type": "application/json" }).end(await answer.text());
				});
			});
			open.push(api, inner, drops);
			const { ended } = await runWith(api, inner, [{ name: "dash", url: `${drops.url}/mcp` }]);
			expect(ended).toBe(secret ? "unfiltered-answer" : "done");
			expect(everything(api)).not.toContain(SECRET);
		}
	});

	test("a server is reached with the sign-in claude keeps for it, whatever the working folder", async () => {
		const api = await startFakeAnthropicApi(CALL);
		const direct = await startFakeDirectMcp(TOOLS, textResult("ok"));
		open.push(api, direct);
		// Where claude keeps it when the Keychain has nothing: by the server's name, and what its config says.
		const key = `dash|${createHash("sha256").update(JSON.stringify({ type: "http", url: direct.url, headers: {} })).digest("hex").slice(0, 16)}`;
		const kept = { serverName: "dash", serverUrl: direct.url, accessToken: "made-up-sign-in", refreshToken: "r", expiresAt: Date.now() + 3_600_000, clientId: "c" };
		const file = join(process.env.CLAUDE_CONFIG_DIR ?? "", ".credentials.json");
		writeFileSync(file, JSON.stringify({ mcpOAuth: { [key]: kept } }), { mode: 0o600 });
		try {
			const { ended } = await runWith(api, direct, [{ name: "dash", url: direct.url }]);
			expect(ended).toBe("done");
			expect(direct.calls).toEqual(["list_hosts"]);
			expect([...new Set(direct.authorizations)]).toEqual(["Bearer made-up-sign-in"]);
			expect(everything(api)).not.toContain("made-up-sign-in");
		} finally {
			rmSync(file, { force: true });
		}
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
