// A Chat conversation's new AI session carries the user's memory: the core
// puts the Knowledge Base's memory index in the chat context of its first
// message, or that memory is off for it; and the MCP host refuses the
// memory tools of a session opened with memory off.
import { afterEach, describe, expect, test } from "vitest";
import type { MemoryIndex } from "../src/core/chat-memory.ts";
import type { AppName } from "../src/identity/session.ts";
import { McpHost } from "../src/mcp/mcp-host.ts";
import { RemoteProxy } from "../src/mcp/remote-proxy.ts";
import { fakeProvider } from "./fake-provider.ts";
import { makeCore } from "./harness.ts";
import { textOf } from "./support/mcp-harness.ts";

const consent = { sensitive: false, projectSettings: false };
const FIRST = "<chat_context>\nHội thoại: Team\nchat_id: 7\n</chat_context>\nxin chào";
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const stop of stops.splice(0)) await stop();
});

function setup(memoryIndex: (chatId: string) => Promise<MemoryIndex | null>) {
	const provider = fakeProvider();
	const asked: string[] = [];
	const { core, work } = makeCore([provider], {
		more: {
			memoryIndex: (chatId) => {
				asked.push(chatId);
				return memoryIndex(chatId);
			},
		},
	});
	stops.push(() => core.stop());
	const open = (memoryOff = false, text = FIRST) =>
		core.create({ provider: "fake", model: "", dir: "", text, consent, device: "phone", chat: { chatId: 7n, title: "Team", app: "", memoryOff } });
	return { core, work, provider, asked, open };
}

describe("a chat session's memory", () => {
	test("puts the memory index and its rules in the first message's chat context", async () => {
		const s = setup(async () => ({ paused: false, text: "- Máy tính: PC Windows" }));
		const thread = await s.open();
		const sent = s.provider.log.sent[0] ?? "";
		expect(s.asked).toEqual(["7"]);
		expect(sent).toContain("- Máy tính: PC Windows");
		expect(sent).toContain("kb_remember");
		expect(sent.indexOf("Luật trí nhớ")).toBeLessThan(sent.indexOf("</chat_context>"));
		expect(sent.endsWith("</chat_context>\nxin chào")).toBe(true);
		expect(s.core.memoryOff(thread.id)).toBe(false);
	});

	test("with memory off reads no index, says so, and remembers the choice", async () => {
		const s = setup(async () => ({ paused: false, text: "- secret plan" }));
		const thread = await s.open(true);
		expect(s.asked).toEqual([]);
		expect(s.provider.log.sent[0]).toContain("tắt trí nhớ cho phiên này");
		expect(s.provider.log.sent[0]).not.toContain("secret plan");
		expect(s.core.memoryOff(thread.id)).toBe(true);
	});

	test("goes on without memory when the Knowledge Base cannot answer", async () => {
		const s = setup(async () => {
			throw new Error("offline");
		});
		await s.open();
		expect(s.provider.log.sent[0]).toBe(FIRST);
	});

	test("turns memory off for good when a device asks for the chat's session again with it off, and reports it", async () => {
		const s = setup(async () => ({ paused: false, text: "- x" }));
		const first = await s.open();
		expect(first.memoryOff).toBe(false);
		const again = await s.open(true, "");
		expect(again.id).toBe(first.id);
		expect(again.memoryOff).toBe(true);
		expect(s.core.memoryOff(first.id)).toBe(true);
		expect((await s.open(false, "")).memoryOff).toBe(true);
	});

	test("reads no index for a first message without the panel's context (the chat inbox's)", async () => {
		const s = setup(async () => ({ paused: false, text: "- x" }));
		await s.open(false, "Tin mới từ Lan: chào");
		expect(s.asked).toEqual([]);
		expect(s.provider.log.sent[0]).toBe("Tin mới từ Lan: chào");
	});

	test("leaves an ordinary session alone", async () => {
		const s = setup(async () => ({ paused: false, text: "- x" }));
		await s.core.create({ provider: "fake", model: "", dir: s.work, text: "hello", consent, device: "phone" });
		expect(s.asked).toEqual([]);
		expect(s.provider.log.sent[0]).toBe("hello");
	});
});

describe("the MCP host in a session with memory off", () => {
	test("refuses kb_remember and kb_memory_index there, and lets other sessions through to the Knowledge Base", async () => {
		const s = setup(async () => null);
		const off = await s.open(true);
		const on = await s.core.create({ provider: "fake", model: "", dir: s.work, text: "", consent, device: "phone", chat: { chatId: 8n, title: "Other", app: "" } });
		const remote = new RemoteProxy({
			endpoint: (_app: AppName) => "http://127.0.0.1:9/mcp",
			token: async () => "t",
			forget: async () => undefined,
			account: () => "a",
		});
		const host = new McpHost(s.work, { remote, memoryOff: (who) => s.core.memoryOff(who), memoryNeedsApproval: (who) => s.core.memoryNeedsApproval(who), askWrite: async () => false });
		stops.push(async () => host.endAll());
		const offId = host.open("wss://tunnel.example", host.tickets.issue(off.id));
		for (const tool of ["remember", "memory_index"]) {
			const refused = await host.call(offId, "kb", tool, { topic: "x", fact: "y" });
			expect(refused.isError).toBe(true);
			expect(textOf(refused)).toContain("memory off");
		}
		const onId = host.open("wss://tunnel.example", host.tickets.issue(on.id));
		const passed = await host.call(onId, "kb", "remember", { topic: "x", fact: "y" });
		expect(textOf(passed)).not.toContain("memory off");
		expect(textOf(passed)).not.toContain("approval");

		// The chat inbox brought someone's messages in: remembering now waits for the user, who says no here.
		s.core.markFromOthers(on.id);
		expect(s.core.memoryNeedsApproval(on.id)).toBe(true);
		const asked = await host.call(onId, "kb", "remember", { topic: "x", fact: "y" });
		expect(asked.isError).toBe(true);
		expect(textOf(asked)).toContain("did not approve");
	});
});
