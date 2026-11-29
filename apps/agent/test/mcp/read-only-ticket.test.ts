// The read-only ticket of a reply analysis: only the named read tools run,
// every write (and kb's remember, which writes without being a write tool)
// is refused before it reaches an app, a run has a budget of calls, each
// result is cut and redacted, and the ticket ends with its run.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { TOOL_GROUPS, ToolTable, toolGroup } from "../../src/mcp/groups.ts";
import { McpHost } from "../../src/mcp/mcp-host.ts";
import { CALLS_SPENT, NOT_READ_ONLY, READ_ONLY_APP_TOOLS, READ_ONLY_MAX_CALLS, READ_ONLY_RESULT_MAX_CHARS, readOnlyAllows } from "../../src/mcp/read-only-scope.ts";
import { RemoteProxy } from "../../src/mcp/remote-proxy.ts";
import { createMcpContext } from "../../src/mcp/mcp-context.ts";
import { registerSessionTools } from "../../src/mcp/session-tool-registry.ts";
import { WORK_FACTS_GROUP } from "../../src/mcp/work-facts/work-facts-tools.ts";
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
		expect(readOnlyAllows("localman", "list_history")).toBe(false);
		expect(readOnlyAllows("tunnel", "tunnel_status")).toBe(false);
		expect(readOnlyAllows("chat", "get_messages")).toBe(true);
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

	function open(table?: ToolTable): { id: string; ticket: string } {
		const ticket = host.issueReadOnly("reply analysis 7", table);
		return { id: host.open("wss://tunnel.example", ticket), ticket };
	}

	test("refuses every write tool of every group, kb remember, secrets, browser and Advisor, before any app hears it", async () => {
		const { id, ticket } = open();
		expect(host.toolMode(ticket)).toBe("readonly");
		expect(host.maySeeWrites(ticket)).toBe(false);
		const refused: [string, string][] = [
			...TOOL_GROUPS.flatMap((g) => g.writeTools.map((tool): [string, string] => [g.name, tool])),
			["kb", "remember"],
			["chat", "search_sessions"],
			["secrets", "request_secret"],
			["browser", "open_browser"],
			["advisor", "advisor_weigh"],
		];
		expect(refused.map(([, tool]) => tool)).toEqual(expect.arrayContaining(["send_message", "send_file", "save_note", "update_note", "upsert_position", "save_assessment"]));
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

	test("runs the run's own work facts tools, cut to the size limit, and ends with the ticket", async () => {
		const table = new ToolTable();
		table.registerTool("gitlab_get_mr", { title: "MR", description: "MR" }, async () => ({ content: [{ type: "text", text: `${"x".repeat(READ_ONLY_RESULT_MAX_CHARS + 50)} ${TOKEN}` }] }));
		const { id, ticket } = open(table);
		const result = await host.call(id, WORK_FACTS_GROUP, "gitlab_get_mr", {});
		expect(text(result).length).toBeLessThan(READ_ONLY_RESULT_MAX_CHARS + 200);
		expect(text(result)).toContain("cut at");
		expect(text(result)).not.toContain(TOKEN);
		expect(host.readOnly.calls(ticket)).toBe(1);
		host.release(ticket);
		expect(host.toolMode(ticket)).toBeUndefined();
		expect(host.readOnly.calls(ticket)).toBe(0);
	});

	test("lists only the allowed read tools and the run's work facts", () => {
		const names: string[] = [];
		// A recorder standing in for the MCP server: only the names it is given matter here.
		const server = { registerTool: (name: string) => void names.push(name) } as unknown as McpServer;
		const table = new ToolTable();
		table.registerTool("myinet_kpi", { title: "KPI", description: "KPI" }, async () => ({ content: [] }));
		registerSessionTools(server, {
			mode: "readonly",
			context: createMcpContext("wss://tunnel.example", mkdtempSync(join(tmpdir(), "tunelo-readonly-list-"))),
			offered: {
				writes: false,
				tools: ["get_messages", "send_message", "search_sessions"].map((name) => ({ name, description: "", inputSchema: {}, group: "chat" as const, exposed: `chat_${name}` })),
			},
			forward: async () => ({ content: [] }),
			runTables: new Map([[WORK_FACTS_GROUP, table]]),
		});
		expect(names.sort()).toEqual(["chat_get_messages", "workfacts_myinet_kpi"]);
	});
});
