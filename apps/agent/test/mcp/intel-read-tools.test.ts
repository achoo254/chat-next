// The security news is strangers' text: the Knowledge Base's intel_list and intel_get go only to a chat session whose AI may
// only read, and that session holds other people's messages from the first read. Anything else is refused before the
// call leaves the machine, and a read-only analysis ticket has no such tool.
import { afterEach, describe, expect, test } from "vitest";
import { effectiveAccess } from "../../src/chat-access/effective-access.ts";
import { providerLimits } from "../../src/chat-access/provider-limits.ts";
import type { AppName } from "../../src/identity/session.ts";
import { toolGroup } from "../../src/mcp/groups.ts";
import { McpHost } from "../../src/mcp/mcp-host.ts";
import { RemoteProxy } from "../../src/mcp/remote-proxy.ts";
import { fakeProvider } from "../fake-provider.ts";
import { makeCore } from "../harness.ts";
import { textOf } from "../support/mcp-harness.ts";

const consent = { sensitive: false, projectSettings: false };
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const stop of stops.splice(0)) await stop();
});

function setup(action: "read-only" | "ask") {
	const { core, work } = makeCore([fakeProvider("claude")], {
		more: {
			isKnownFolder: () => true,
			isTrusted: () => true,
			chatAccess: (id) => ({
				access: effectiveAccess({ machine: { scope: "folders", action, folders: ["/work/a"], mcp: [] }, provider: providerLimits(id), pushesMessages: false, sandboxAvailable: false, platform: "linux" }),
				blocked: [],
			}),
		},
	});
	stops.push(() => core.stop());
	// Nothing listens here: a call that is let through fails on the connection, never with the refusal.
	const remote = new RemoteProxy({ endpoint: (_app: AppName) => "http://127.0.0.1:9/mcp", token: async () => "t", forget: async () => undefined, account: () => "a" });
	const host = new McpHost(work, { remote, readsOnly: (who) => core.readsOnly(who), markFromOthers: (who) => core.markFromOthers(who), memoryNeedsApproval: (who) => core.memoryNeedsApproval(who) });
	stops.push(async () => host.endAll());
	return { core, work, host };
}

const REFUSAL = /only in a chat session whose AI may only read/;

describe("reading the security news", () => {
	test("the tools are tools of the Knowledge Base; the hand-over is internal, never offered", () => {
		const group = toolGroup("kb");
		expect(group?.allowedTools).toEqual(expect.arrayContaining(["intel_list", "intel_get", "intel_triage_guide"]));
		expect(group?.allowedTools).not.toContain("intel_add_items");
		expect(group?.internalTools).toContain("intel_add_items");
		expect(group?.writeTools).not.toContain("intel_list");
		expect(toolGroup("hanhtrinh")?.allowedTools.some((t) => t.includes("intel"))).toBe(false);
	});

	test("a read-only chat session may read, and holds other people's messages from then on", async () => {
		const s = setup("read-only");
		const thread = await s.core.create({ provider: "claude", model: "", dir: "", text: "", consent, device: "phone", chat: { chatId: 3n, title: "Tình báo", app: "" } });
		expect(s.core.readsOnly(thread.id)).toBe(true);
		expect(s.core.memoryNeedsApproval(thread.id)).toBe(false);
		const id = s.host.open("wss://tunnel.example", s.host.tickets.issue(thread.id));
		const answer = await s.host.call(id, "kb", "intel_list", {});
		expect(textOf(answer)).not.toMatch(REFUSAL);
		expect(s.core.memoryNeedsApproval(thread.id)).toBe(true);
	});

	test("a chat session that may ask or change is refused, and holds nothing from others", async () => {
		const s = setup("ask");
		const thread = await s.core.create({ provider: "claude", model: "", dir: "", text: "", consent, device: "phone", chat: { chatId: 4n, title: "Nhóm", app: "" } });
		expect(s.core.readsOnly(thread.id)).toBe(false);
		const id = s.host.open("wss://tunnel.example", s.host.tickets.issue(thread.id));
		for (const tool of ["intel_list", "intel_get"]) {
			const refused = await s.host.call(id, "kb", tool, { id: "x" });
			expect(refused.isError, tool).toBe(true);
			expect(textOf(refused)).toMatch(REFUSAL);
		}
		expect(s.core.memoryNeedsApproval(thread.id)).toBe(false);
	});

	test("a session that is no chat conversation, and a client with no ticket, are refused", async () => {
		const s = setup("read-only");
		const plain = await s.core.create({ provider: "claude", model: "", dir: s.work, text: "", consent, device: "phone" });
		expect(s.core.readsOnly(plain.id)).toBe(false);
		const inPlain = s.host.open("wss://tunnel.example", s.host.tickets.issue(plain.id));
		expect(textOf(await s.host.call(inPlain, "kb", "intel_list", {}))).toMatch(REFUSAL);
		const noTicket = s.host.open("wss://tunnel.example");
		expect(textOf(await s.host.call(noTicket, "kb", "intel_list", {}))).toMatch(REFUSAL);
	});

	test("a read-only analysis ticket does not have them", async () => {
		const s = setup("read-only");
		const id = s.host.open("wss://tunnel.example", s.host.issueReadOnly("reply"));
		const refused = await s.host.call(id, "kb", "intel_list", {});
		expect(refused.isError).toBe(true);
		expect(textOf(refused)).toMatch(/may only read/);
	});
});
