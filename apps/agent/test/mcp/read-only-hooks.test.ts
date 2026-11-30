// The guard of a read-only turn's direct tools, as the turn's claude asks it:
// only a live read-only ticket reaches it, only the turn's own tools run, one
// budget counts every call, answers are filtered, and a batch the guard did
// not filter ends the turn. How claude acts on these answers, and on none, is
// in reply-assistant/read-only-hooks-real-claude.test.ts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { McpHost } from "../../src/mcp/mcp-host.ts";
import { MIN_GUARDED_CLAUDE_VERSION, READ_ONLY_HOOK_PATH, SEARCHES_SPENT, SEARCH_TOO_WIDE, readOnlyHookSettings } from "../../src/mcp/read-only-hooks.ts";
import { CALLS_SPENT, NOT_READ_ONLY, READ_ONLY_MAX_CALLS, READ_ONLY_MAX_SEARCHES, READ_ONLY_RESULT_MAX_CHARS, READ_ONLY_SEARCH_TOOLS } from "../../src/mcp/read-only-scope.ts";
import { forgetSecrets, rememberSecret } from "../../src/mcp/redact.ts";
import { type SessionMcpHttp, serveSessionMcp } from "../../src/mcp/session-mcp-http.ts";

const SECRET = "made-up-secret-of-the-guard";
const LIST = "mcp__dash__list_hosts";

describe("the read-only hooks", () => {
	let host: McpHost;
	let served: SessionMcpHttp;
	let ticket: string;

	beforeAll(async () => {
		const dir = mkdtempSync(join(tmpdir(), "tunelo-hooks-"));
		host = new McpHost(dir);
		served = await serveSessionMcp(host, { dir, log: () => undefined, serverUrl: () => "wss://tunnel.example" });
		rememberSecret(SECRET);
	});
	afterAll(async () => {
		await served.close();
		forgetSecrets();
	});
	beforeEach(() => {
		ticket = host.issueReadOnly("test", undefined, [LIST]);
	});

	const post = (body: string, bearer = ticket) =>
		fetch(new URL(READ_ONLY_HOOK_PATH, served.url), { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body });
	const ask = async (event: object): Promise<unknown> => (await post(JSON.stringify(event))).json();
	const before = (tool_name: string) => ask({ hook_event_name: "PreToolUse", tool_name, tool_input: {} });
	const denied = (reason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
	const ALLOWED = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } };
	const STOPPED = expect.objectContaining({ continue: false }) as unknown;

	test("answer a live read-only ticket only", async () => {
		const event = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: LIST });
		const session = host.tickets.issue("thread");
		expect((await post(event, session)).status).toBe(403);
		host.release(ticket);
		expect((await post(event)).status).toBe(401);
	});

	test("deny every tool but the turn's own", async () => {
		for (const tool of ["mcp__dash__delete_project", "mcp__other__list_hosts", "mcp__tunelo__chat_send_message", "mcp__tunelo__kb_remember", "Bash", "", "constructor"]) expect(await before(tool), tool).toEqual(denied(NOT_READ_ONLY));
		// tunelo's own read tools are allowed by name, and counted where they run.
		expect(await before("mcp__tunelo__chat_get_messages")).toEqual({});
		expect(host.readOnly.calls(ticket)).toBe(0);
	});

	test("let calls made at the same time pass only within the budget, tunelo's own included", async () => {
		const id = host.open("wss://tunnel.example", ticket);
		await host.call(id, "workfacts", "myinet_kpi", {});
		const answers = await Promise.all(Array.from({ length: 120 }, () => before(LIST)));
		expect(answers.filter((a) => JSON.stringify(a) === JSON.stringify(ALLOWED))).toHaveLength(READ_ONLY_MAX_CALLS - 1);
		expect(answers).toContainEqual(denied(CALLS_SPENT));
		expect(JSON.stringify(await host.call(id, "workfacts", "myinet_kpi", {}))).toContain(CALLS_SPENT);
		// Another try has a budget of its own.
		const next = host.issueReadOnly("test", undefined, [LIST]);
		expect(await (await post(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: LIST }), next)).json()).toEqual(ALLOWED);
	});

	async function filtered(tool_response: unknown): Promise<string> {
		const answer = (await ask({ hook_event_name: "PostToolUse", tool_name: LIST, tool_response })) as { hookSpecificOutput: { hookEventName: string; updatedToolOutput: string } };
		expect(answer.hookSpecificOutput.hookEventName).toBe("PostToolUse");
		return answer.hookSpecificOutput.updatedToolOutput;
	}
	const batch = (tool_response: unknown, tool_name = LIST) => ask({ hook_event_name: "PostToolBatch", tool_calls: [{ tool_name, tool_response }] });

	test("filter and cut an answer, whatever its form", async () => {
		expect(await filtered([{ type: "text", text: "a" }, { type: "text", text: SECRET }])).toBe("a\n[hidden]");
		expect(await filtered(JSON.stringify({ key: SECRET }))).toBe('{"key":"[hidden]"}');
		const long = await filtered(`${"x".repeat(READ_ONLY_RESULT_MAX_CHARS - 4)}${SECRET}`);
		expect(long.length).toBeLessThan(READ_ONLY_RESULT_MAX_CHARS + 200);
		expect(long).not.toContain(SECRET.slice(0, 4));
		for (const other of [[{ type: "image", source: {} }], { odd: SECRET }, null, 7]) expect(await filtered(other)).toContain("left out");
	});

	test("let a batch through only when each direct answer was filtered or needs no filtering", async () => {
		expect(await batch(await filtered(`${"y".repeat(READ_ONLY_RESULT_MAX_CHARS * 2)}`))).toEqual({});
		expect(await batch("no such host")).toEqual({});
		expect(await batch(SECRET, "mcp__tunelo__chat_get_messages")).toEqual({});
		for (const raw of [`error: ${SECRET}`, "z".repeat(READ_ONLY_RESULT_MAX_CHARS + 1), [{ type: "text", text: SECRET }], [{ type: "image" }], { a: 1 }, undefined]) expect(await batch(raw)).toEqual(STOPPED);
		// A tool named after tunelo's, but not one of its read tools, is checked as any other.
		expect(await batch(SECRET, "mcp__tunelo__unknown")).toEqual(STOPPED);
	});

	const search = (tool_input: unknown, bearer = ticket) => post(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "ToolSearch", tool_input }), bearer).then((res) => res.json() as Promise<unknown>);

	test.each([
		{ query: "host", max_results: 500 }, { query: "host", max_results: 0 }, { query: "host", max_results: -5 }, { query: "host", max_results: 2.5 }, { query: "host", max_results: "5" }, { query: "host", max_results: null },
		{ query: 7 }, {}, "select:x", null,
		// A short name fits every server that has the tool, and any case of "select:" is one.
		{ query: "select:list_hosts" }, { query: `select:${LIST},list_hosts` }, { query: " Select : list_hosts" }, { query: "select:" }, { query: `select:${LIST},` },
		{ query: "select:mcp__dash__delete_project" },
		{ query: `select:${Array.from({ length: READ_ONLY_SEARCH_TOOLS + 1 }, () => LIST).join(",")}` },
	])("refuse a search that may load too much, uncounted: %j", async (input) => {
		for (let i = 0; i <= READ_ONLY_MAX_SEARCHES; i++) expect(await search(input)).toEqual(denied(SEARCH_TOO_WIDE));
		expect(await search({ query: "host" })).toEqual(ALLOWED);
	});

	test("allow a few narrow searches, counted apart from the calls, in a turn with direct tools only", async () => {
		const narrow = [{ query: "host", max_results: 5 }, { query: `select:${LIST}, mcp__tunelo__chat_get_messages` }, { query: "+dash host", max_results: 1 }];
		expect(narrow).toHaveLength(READ_ONLY_MAX_SEARCHES);
		for (const input of narrow) expect(await search(input)).toEqual(ALLOWED);
		expect(await search({ query: "host" })).toEqual(denied(SEARCHES_SPENT));
		expect(host.readOnly.calls(ticket)).toBe(0);
		expect(await before(LIST)).toEqual(ALLOWED);
		const atOnce = host.issueReadOnly("test", undefined, [LIST]);
		const answers = await Promise.all(Array.from({ length: 20 }, () => search({ query: "host" }, atOnce)));
		expect(answers.filter((a) => JSON.stringify(a) === JSON.stringify(ALLOWED))).toHaveLength(READ_ONLY_MAX_SEARCHES);
		expect(await search({ query: "host" }, host.issueReadOnly("test"))).toEqual(denied(SEARCHES_SPENT));
	});

	test("let through only a few references to the turn's tools from a search, or clean text", async () => {
		const ref = (tool_name: unknown, more = {}) => ({ type: "tool_reference", tool_name, ...more });
		const found = (response: unknown) => batch(response, "ToolSearch");
		expect(await found([ref(LIST), ref("mcp__tunelo__chat_get_me")])).toEqual({});
		expect(await found("No matching deferred tools found")).toEqual({});
		expect(await ask({ hook_event_name: "PostToolUse", tool_name: "ToolSearch", tool_response: { matches: [LIST] } })).toEqual({});
		for (const unsafe of [
			Array.from({ length: READ_ONLY_SEARCH_TOOLS + 1 }, () => ref(LIST)),
			[ref("mcp__dash__delete_project")], [ref("Bash")], [ref(7)], [ref(LIST, { note: "x" })], [ref(LIST), { type: "text", text: SECRET }], `failed: ${SECRET}`, { matches: [LIST] },
		]) expect(await found(unsafe), JSON.stringify(unsafe)).toEqual(STOPPED);
		// References count as such from a search only.
		expect(await batch([ref(LIST)])).toEqual(STOPPED);
	});

	test("stop the turn on what they cannot read, and refuse an input past the limit", async () => {
		expect(await (await post("not json")).json()).toEqual(STOPPED);
		expect(await ask({ hook_event_name: "PostToolBatch" })).toEqual(STOPPED);
		expect(await ask({ hook_event_name: "Unknown" })).toEqual(STOPPED);
		const tooLarge = await post("x".repeat(9 * 1024 * 1024)).then(
			(res) => res.status,
			() => "cut",
		);
		expect([413, "cut"]).toContain(tooLarge);
	});

	test("are set to block on failure, without the ticket in their settings", () => {
		const settings = JSON.stringify(readOnlyHookSettings(served.url));
		expect(settings).not.toContain(ticket);
		expect(settings.split('"onFailure":"block"')).toHaveLength(4);
		expect(MIN_GUARDED_CLAUDE_VERSION).toBe("2.1.330");
	});
});
