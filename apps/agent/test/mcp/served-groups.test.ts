// Hành Trình's tools are served only while the machine's access is not off,
// whatever `mcpGroups` lists; the other groups follow `mcpGroups` as before.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { McpHost } from "../../src/mcp/mcp-host.ts";
import { servedGroups } from "../../src/mcp/served-groups.ts";
import { textOf } from "../support/mcp-harness.ts";

describe("the MCP groups a machine serves", () => {
	test("unset access is off: every group but Hành Trình", () => {
		expect(servedGroups({})).toEqual(["tunnel", "chat", "localman", "kb"]);
		expect(servedGroups({ hanhtrinhAccess: "off" })).toEqual(["tunnel", "chat", "localman", "kb"]);
	});

	test("on and money serve Hành Trình", () => {
		expect(servedGroups({ hanhtrinhAccess: "on" })).toContain("hanhtrinh");
		expect(servedGroups({ hanhtrinhAccess: "money" })).toContain("hanhtrinh");
	});

	test("intel hands news over from the machine: no Hành Trình tool is served to an AI", () => {
		expect(servedGroups({ hanhtrinhAccess: "intel" })).not.toContain("hanhtrinh");
	});

	test("mcpGroups still narrows, and access off hides Hành Trình even when listed", () => {
		expect(servedGroups({ mcpGroups: ["chat", "hanhtrinh"], hanhtrinhAccess: "on" })).toEqual(["chat", "hanhtrinh"]);
		expect(servedGroups({ mcpGroups: ["chat", "hanhtrinh"] })).toEqual(["chat"]);
		expect(servedGroups({ mcpGroups: ["chat"], hanhtrinhAccess: "money" })).toEqual(["chat"]);
	});

	test("a level config.json does not know is off", () => {
		const edited = JSON.parse('{"hanhtrinhAccess":"all"}') as Parameters<typeof servedGroups>[0];
		expect(servedGroups(edited)).not.toContain("hanhtrinh");
	});

	describe("in the service's MCP host", () => {
		let dir = "";
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "tunelo-served-"));
		});
		afterEach(() => rmSync(dir, { recursive: true, force: true }));

		test("Hành Trình off: its tools are refused before anything leaves the machine", async () => {
			const host = new McpHost(dir, { enabledGroups: () => servedGroups({}) });
			expect(host.groupOn("hanhtrinh")).toBe(false);
			expect(host.groupOn("chat")).toBe(true);
			const result = await host.serviceCall("hanhtrinh", "get_profile_summary", {});
			expect(result.isError).toBe(true);
			expect(textOf(result)).toMatch(/hanhtrinh tools are off on this machine/);
		});

		test("Hành Trình on: the group is on", () => {
			const host = new McpHost(dir, { enabledGroups: () => servedGroups({ hanhtrinhAccess: "on" }) });
			expect(host.groupOn("hanhtrinh")).toBe(true);
		});
	});
});

describe("the hand-over of security news", () => {
	test("is no tool of any group, so an AI at no level can call it", async () => {
		const { TOOL_GROUPS } = await import("../../src/mcp/groups.ts");
		for (const group of TOOL_GROUPS) expect(group.allowedTools).not.toContain("add_intel_items");
	});
});
