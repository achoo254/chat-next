// The read-only ticket of a reply analysis: only the named read tools run
// (Localman's read tools among them, their request headers masked), every
// write (Localman's send_request and create_collection_node, and kb's
// remember, which writes without being a write tool) is refused before it
// reaches an app, a run has a budget of calls, each result is cut and
// redacted, and the ticket ends with its run.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { TOOL_GROUPS, toolGroup } from "../../src/mcp/groups.ts";
import { McpHost } from "../../src/mcp/mcp-host.ts";
import { CALLS_SPENT, NOT_READ_ONLY, READ_ONLY_APP_TOOLS, READ_ONLY_MAX_CALLS, limitResult, readOnlyAllows, READ_ONLY_RESULT_MAX_CHARS } from "../../src/mcp/read-only-scope.ts";
import { RemoteProxy } from "../../src/mcp/remote-proxy.ts";
import { createMcpContext } from "../../src/mcp/mcp-context.ts";
import { registerSessionTools } from "../../src/mcp/session-tool-registry.ts";
import { type FakeMcpApp, startFakeMcpApp } from "../support/fake-mcp-app.ts";

// A JWT-shaped stand-in, put together here so no token-shaped text sits in the source.
const TOKEN = ["eyJhbGciOiJFUzI1NiJ9", "eyJhdWQiOiJyZWFkIn0", "c2lncmVhZA"].join(".");

function text(result: CallToolResult): string {
	return result.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
}

describe("the read-only tool list", () => {
	test("names only tools its groups allow, and no write tool, remember or session recall", () => {
		for (const [name, tools] of Object.entries(READ_ONLY_APP_TOOLS)) {
			const group = toolGroup(name);
			for (const tool of tools ?? []) {
				expect(group?.allowedTools).toContain(tool);
				expect(group?.writeTools).not.toContain(tool);
			}
		}
		expect(readOnlyAllows("kb", "remember")).toBe(false);
		expect(readOnlyAllows("chat", "search_sessions")).toBe(false);
		expect(readOnlyAllows("tunnel", "tunnel_status")).toBe(false);
		expect(readOnlyAllows("workfacts", "gitlab_get_mr")).toBe(false);
		expect(readOnlyAllows("chat", "get_messages")).toBe(true);
	});

	test("holds exactly Localman's read tools, never send_request or create_collection_node", () => {
		expect([...(READ_ONLY_APP_TOOLS.localman ?? [])].sort()).toEqual(
			["get_collection", "get_history_entry", "list_collections", "list_history", "list_machine_ports", "list_machines", "list_workspaces", "search_collections"].sort(),
		);
		expect(readOnlyAllows("localman", "send_request")).toBe(false);
		expect(readOnlyAllows("localman", "create_collection_node")).toBe(false);
	});

	test("cuts a long result, saying so", () => {
		const cut = limitResult({ content: [{ type: "text", text: "x".repeat(READ_ONLY_RESULT_MAX_CHARS + 50) }] });
		expect(text(cut).length).toBeLessThan(READ_ONLY_RESULT_MAX_CHARS + 200);
		expect(text(cut)).toContain("cut at");
	});
});

describe("a read-only ticket", () => {
	let chat: FakeMcpApp;
	let host: McpHost;

	beforeAll(async () => {
		chat = await startFakeMcpApp();
		chat.accepted.add(TOKEN);
		chat.inbox = { selfId: 1, chats: new Map([[7, [{ seq: 1, from_id: 2, text: "hi" }]]]), hidden: new Set(), users: [{ id: 2, name: "Lan" }] };
	});
	afterAll(() => chat.close());
	beforeEach(() => {
		chat.calls.length = 0;
		const remote = new RemoteProxy({ endpoint: () => chat.url, token: async () => TOKEN, forget: async () => undefined, account: () => "a" });
		host = new McpHost(mkdtempSync(join(tmpdir(), "tunelo-readonly-")), { remote });
	});

	function open(): { id: string; ticket: string } {
		const ticket = host.issueReadOnly("reply analysis 7");
		return { id: host.open("wss://tunnel.example", ticket), ticket };
	}

	test("refuses every write tool of every group, kb remember, browser and Advisor, before any app hears it", async () => {
		const { id, ticket } = open();
		expect(host.toolMode(ticket)).toBe("readonly");
		expect(host.maySeeWrites(ticket)).toBe(false);
		const refused: [string, string][] = [
			...TOOL_GROUPS.flatMap((g) => g.writeTools.map((tool): [string, string] => [g.name, tool])),
			["kb", "remember"],
			["chat", "search_sessions"],
			["browser", "open_browser"],
			["advisor", "advisor_weigh"],
		];
		expect(refused.map(([, tool]) => tool)).toEqual(expect.arrayContaining(["send_message", "send_file", "save_note", "update_note", "upsert_position", "save_assessment", "send_request", "create_collection_node"]));
		for (const [group, tool] of refused) {
			const result = await host.call(id, group, tool, { chat_id: 7, text: "x" });
			expect(result.isError, `${group} ${tool}`).toBe(true);
			expect(text(result)).toBe(NOT_READ_ONLY);
		}
		expect(chat.calls).toEqual([]);
	});

	test("runs an allowed read, redacted, and stops after its budget of calls", async () => {
		const { id } = open();
		const first = await host.call(id, "chat", "get_messages", { chat_id: 7, limit: 5 });
		expect(first.isError).toBeUndefined();
		expect(text(first)).toContain('"text":"hi"');
		for (let i = 1; i < READ_ONLY_MAX_CALLS; i++) await host.call(id, "chat", "get_me", {});
		const over = await host.call(id, "chat", "get_me", {});
		expect(text(over)).toBe(CALLS_SPENT);
		expect(chat.calls).toHaveLength(READ_ONLY_MAX_CALLS);
	});

	test("runs Localman's reads with the request headers masked, and ends with the ticket", async () => {
		const { id, ticket } = open();
		const entry = await host.call(id, "localman", "get_history_entry", { id: "h1" });
		expect(entry.isError).toBeUndefined();
		expect(text(entry)).not.toContain("dXNlcjpwYXNz");
		expect(text(entry)).not.toContain("sid=secret");
		expect(text(entry)).toContain("*/*");
		const listed = await host.call(id, "localman", "list_workspaces", {});
		expect(text(listed)).toContain("Personal");
		expect(chat.calls.map((c) => c.name)).toEqual(["get_history_entry", "list_workspaces"]);
		expect(host.readOnly.calls(ticket)).toBe(2);
		host.release(ticket);
		expect(host.toolMode(ticket)).toBeUndefined();
		expect(host.readOnly.calls(ticket)).toBe(0);
	});

	test("lists only the allowed read tools", () => {
		const names: string[] = [];
		// A recorder standing in for the MCP server: only the names it is given matter here.
		const server = { registerTool: (name: string) => void names.push(name) } as unknown as McpServer;
		registerSessionTools(server, {
			mode: "readonly",
			context: createMcpContext("wss://tunnel.example", mkdtempSync(join(tmpdir(), "tunelo-readonly-list-"))),
			offered: {
				writes: false,
				tools: [
					...["get_messages", "send_message", "search_sessions"].map((name) => ({ name, description: "", inputSchema: {}, group: "chat" as const, exposed: `chat_${name}` })),
					...["list_history", "send_request", "create_collection_node"].map((name) => ({ name, description: "", inputSchema: {}, group: "localman" as const, exposed: `localman_${name}` })),
				],
			},
			forward: async () => ({ content: [] }),
		});
		expect(names.sort()).toEqual(["chat_get_messages", "localman_list_history"]);
	});
});
