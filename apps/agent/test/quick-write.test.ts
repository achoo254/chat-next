// Quick writes from the Chat composer: one call of the app's MCP tool made
// by the service (two for save_note), no AI turn, no card. A text holding a
// secret never leaves the machine; a Hành Trình write can be taken back
// once with its undo token.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { QuickWriteError, QuickWriteTarget } from "@achoo254/chat-proto/remote/remote";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { McpHost } from "../src/mcp/mcp-host.ts";
import { OpLog } from "../src/mcp/op-log.ts";
import { RemoteProxy } from "../src/mcp/remote-proxy.ts";
import { type FakeMcpApp, startFakeMcpApp } from "./support/fake-mcp-app.ts";
import { DEFAULT_MEMORY_TOPIC, groupOrigin, type QuickWriteGroup, type QuickWriteHost, QuickWriter, UNDO_TTL_MS, holdsSecret, localDay } from "../src/quick-write/quick-write.ts";

const json = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const toolError = (code: string, message: string): CallToolResult => ({ isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code, message } }) }] });

// The Knowledge Base lives in Chat: its links are Chat's /kb pages.
const KB = "https://chat.example";
const HT = "https://hanhtrinh.example";

/** A host whose app servers answer from `answers` (by tool), recording each call. */
function fakeHost(answers: Record<string, (args: Record<string, unknown>) => CallToolResult>, off: QuickWriteGroup[] = []) {
	const calls: { group: string; tool: string; args: Record<string, unknown>; internal: boolean }[] = [];
	const answer = (internal: boolean) => async (group: QuickWriteGroup, tool: string, args: Record<string, unknown>) => {
		calls.push({ group, tool, args, internal });
		const run = answers[tool];
		return run ? run(args) : toolError("unknown", `no ${tool}`);
	};
	const host: QuickWriteHost = {
		groupOn: (group) => !off.includes(group),
		serviceCall: answer(false),
		serviceCallInternal: answer(true),
		appOrigin: (group) => (group === "kb" ? KB : HT),
	};
	return { host, calls };
}

const NOW = new Date(2026, 10, 29, 9, 30);

describe("quick writes", () => {
	test("/nho remembers under the default topic, with the memory's link and its undo page", async () => {
		const { host, calls } = fakeHost({
			remember: (args) => json({ remembered: true, action: "created", topic: args.topic, url: `${KB}/kb/d/m1`, undo_url: `${KB}/kb/memory?undo=u1` }),
		});
		const out = await new QuickWriter(host).write({ target: QuickWriteTarget.MEMORY, text: "  thử lệnh nhanh  ", title: "" });
		expect(out).toMatchObject({ ok: true, title: DEFAULT_MEMORY_TOPIC, link: `${KB}/kb/d/m1`, undoLink: `${KB}/kb/memory?undo=u1`, undoToken: "" });
		expect(calls).toEqual([{ group: "kb", tool: "remember", args: { topic: DEFAULT_MEMORY_TOPIC, fact: "thử lệnh nhanh" }, internal: false }]);
	});

	test("a link of another origin is dropped", async () => {
		// The old Knowledge Base's origin is another origin now too.
		const { host } = fakeHost({ remember: () => json({ remembered: true, topic: "x", url: "https://kb.example/d/1", undo_url: "http://chat.example/kb/memory?undo=1" }) });
		const out = await new QuickWriter(host).write({ target: QuickWriteTarget.MEMORY, text: "fact", title: "" });
		expect(out).toMatchObject({ ok: true, link: "", undoLink: "" });
	});

	test("/ghi runs save_note's two calls on the machine and links the saved note", async () => {
		const { host, calls } = fakeHost({
			save_note: (args) =>
				args.confirm_token === "ct-9"
					? json({ saved: true, document: { id: "d2", title: args.title, url: `${KB}/kb/d/d2` } })
					: json({ preview: { title: args.title }, confirm_token: "ct-9", next: "call again" }),
		});
		const out = await new QuickWriter(host).write({ target: QuickWriteTarget.NOTE, text: "nội dung", title: "Tiêu đề" });
		expect(out).toMatchObject({ ok: true, title: "Tiêu đề", link: `${KB}/kb/d/d2`, undoToken: "", undoLink: "" });
		expect(calls.map((c) => c.args)).toEqual([
			{ title: "Tiêu đề", markdown: "nội dung" },
			{ title: "Tiêu đề", markdown: "nội dung", confirm_token: "ct-9" },
		]);
	});

	test("a note needs a title; an empty text is refused; neither calls the app", async () => {
		const { host, calls } = fakeHost({});
		const writer = new QuickWriter(host);
		expect((await writer.write({ target: QuickWriteTarget.NOTE, text: "x", title: " " })).error).toBe(QuickWriteError.INVALID);
		expect((await writer.write({ target: QuickWriteTarget.JOURNAL, text: "   ", title: "" })).error).toBe(QuickWriteError.INVALID);
		expect((await writer.write({ target: QuickWriteTarget.UNSPECIFIED, text: "x", title: "" })).error).toBe(QuickWriteError.INVALID);
		expect(calls).toHaveLength(0);
	});

	test("a text holding a secret is refused before any call", async () => {
		const { host, calls } = fakeHost({ remember: () => json({ remembered: true }) });
		const writer = new QuickWriter(host);
		for (const text of [
			"token ghp_" + "a".repeat(36), // secret-approved: fake fixture
			"DB_PASSWORD=hunter2hunter2", // secret-approved: fake fixture
			"Authorization: Bearer abcdefghijklmnop", // secret-approved: fake fixture
			"-----BEGIN OPENSSH PRIVATE KEY-----\nabc", // secret-approved: fake fixture
		]) {
			const out = await writer.write({ target: QuickWriteTarget.MEMORY, text, title: "" });
			expect(out).toMatchObject({ ok: false, error: QuickWriteError.SECRET });
		}
		expect((await writer.write({ target: QuickWriteTarget.NOTE, text: "ok", title: "api_key=sk-" + "b".repeat(40) })).error).toBe(QuickWriteError.SECRET); // secret-approved: fake fixture
		expect(calls).toHaveLength(0);
		expect(holdsSecret("Họp lúc 9 giờ với nhóm hạ tầng")).toBe(false);
	});

	test("the app's own secret refusal and a missing sign-in say so", async () => {
		const secret = fakeHost({ remember: () => toolError("secret_detected", "The text holds a GitHub token.") });
		expect((await new QuickWriter(secret.host).write({ target: QuickWriteTarget.MEMORY, text: "x", title: "" })).error).toBe(QuickWriteError.SECRET);
		const signedOut = fakeHost({ add_journal_entry: () => ({ isError: true, content: [{ type: "text", text: "This machine's sign-in does not cover Hành Trình yet: run `tunelo login` on the machine" }] }) });
		const out = await new QuickWriter(signedOut.host).write({ target: QuickWriteTarget.JOURNAL, text: "x", title: "" });
		expect(out).toMatchObject({ ok: false, error: QuickWriteError.SIGNED_OUT });
	});

	test("a group turned off on the machine is refused without a call", async () => {
		const { host, calls } = fakeHost({}, ["hanhtrinh"]);
		expect((await new QuickWriter(host).write({ target: QuickWriteTarget.JOURNAL, text: "x", title: "" })).error).toBe(QuickWriteError.OFF);
		expect(calls).toHaveLength(0);
	});

	test("/nhatky writes one entry dated today, and its undo deletes it once", async () => {
		const { host, calls } = fakeHost({
			add_journal_entry: (args) => json({ journalEntry: { id: "j-1", ...args } }),
			delete_journal_entry: (args) => json({ deleted: args.id }),
		});
		const writer = new QuickWriter(host, { now: () => NOW });
		const out = await writer.write({ target: QuickWriteTarget.JOURNAL, text: "Sếp khen bản thiết kế API", title: "" });
		expect(out).toMatchObject({ ok: true, title: "Sếp khen bản thiết kế API", link: `${HT}/journal` });
		expect(calls[0]).toEqual({ group: "hanhtrinh", tool: "add_journal_entry", args: { happenedOn: "2026-11-29", content: "Sếp khen bản thiết kế API" }, internal: false });
		expect(out.undoToken).not.toBe("");
		expect(await writer.undo(out.undoToken)).toMatchObject({ ok: true, target: QuickWriteTarget.JOURNAL });
		expect(calls[1]).toEqual({ group: "hanhtrinh", tool: "delete_journal_entry", args: { id: "j-1" }, internal: true });
		expect((await writer.undo(out.undoToken)).error).toBe(QuickWriteError.UNDO_GONE);
		expect(calls).toHaveLength(2);
	});

	test("an undo token expires after an hour", async () => {
		let now = NOW.getTime();
		const { host } = fakeHost({ add_journal_entry: () => json({ journalEntry: { id: "j-2" } }) });
		const writer = new QuickWriter(host, { now: () => new Date(now) });
		const out = await writer.write({ target: QuickWriteTarget.JOURNAL, text: "x", title: "" });
		now += UNDO_TTL_MS;
		expect((await writer.undo(out.undoToken)).error).toBe(QuickWriteError.UNDO_GONE);
	});

	test("/thanhtich goes on the current job; a long text keeps its start as the title", async () => {
		const { host, calls } = fakeHost({
			get_profile_summary: () => json({ positions: [{ id: "p-old", endDate: "2020-01-01" }, { id: "p-now", endDate: null }] }),
			add_achievement: () => json({ achievement: { id: "a-1" } }),
			delete_achievement: () => json({ deleted: "a-1" }),
		});
		const writer = new QuickWriter(host, { now: () => NOW });
		const long = "Giảm 30% chi phí hạ tầng ".repeat(20).trim();
		const out = await writer.write({ target: QuickWriteTarget.ACHIEVEMENT, text: long, title: "" });
		expect(out).toMatchObject({ ok: true, link: `${HT}/positions` });
		const args = calls[1]?.args ?? {};
		expect(args).toMatchObject({ positionId: "p-now", kind: "achievement", achievedOn: "2026-11-29", description: long });
		expect(String(args.title).length).toBeLessThanOrEqual(120);
		await writer.undo(out.undoToken);
		expect(calls[2]).toMatchObject({ tool: "delete_achievement", args: { id: "a-1" }, internal: true });
	});

	test("/thanhtich without any job says so", async () => {
		const { host, calls } = fakeHost({ get_profile_summary: () => json({ positions: [] }) });
		expect((await new QuickWriter(host).write({ target: QuickWriteTarget.ACHIEVEMENT, text: "x", title: "" })).error).toBe(QuickWriteError.NO_JOB);
		expect(calls.map((c) => c.tool)).toEqual(["get_profile_summary"]);
	});

	test("a repeated request id gets the first answer without writing twice; a failed write is tried again", async () => {
		let fail = true;
		const { host, calls } = fakeHost({
			add_journal_entry: () => (fail ? toolError("internal", "down") : json({ journalEntry: { id: "j-9" } })),
		});
		const writer = new QuickWriter(host, { now: () => NOW });
		const req = { target: QuickWriteTarget.JOURNAL, text: "x", title: "", requestId: "r-1" };
		expect((await writer.write(req)).error).toBe(QuickWriteError.FAILED);
		fail = false;
		const [first, again] = await Promise.all([writer.write(req), writer.write(req)]);
		expect(first.ok).toBe(true);
		expect(again).toEqual(first);
		expect(await writer.write(req)).toEqual(first);
		expect(calls.filter((c) => c.tool === "add_journal_entry")).toHaveLength(2);
	});

	test("an undo that fails can be tried again", async () => {
		let down = true;
		const { host } = fakeHost({
			add_journal_entry: () => json({ journalEntry: { id: "j-3" } }),
			delete_journal_entry: () => (down ? toolError("internal", "down") : json({ deleted: "j-3" })),
		});
		const writer = new QuickWriter(host, { now: () => NOW });
		const out = await writer.write({ target: QuickWriteTarget.JOURNAL, text: "x", title: "" });
		expect((await writer.undo(out.undoToken)).ok).toBe(false);
		down = false;
		expect((await writer.undo(out.undoToken)).ok).toBe(true);
	});

	test("/thanhtich takes the open job with the newest start, whatever the order listed", async () => {
		const { host, calls } = fakeHost({
			get_profile_summary: () => json({ positions: [{ id: "p-a", startDate: "2018-01-01", endDate: null }, { id: "p-b", startDate: "2023-05-01", endDate: null }, { id: "p-c", startDate: "2024-01-01", endDate: "2024-06-01" }] }),
			add_achievement: () => json({ achievement: { id: "a-2" } }),
		});
		await new QuickWriter(host, { now: () => NOW }).write({ target: QuickWriteTarget.ACHIEVEMENT, text: "x", title: "" });
		expect(calls[1]?.args).toMatchObject({ positionId: "p-b" });
	});

	test("localDay is the machine's calendar day", () => {
		expect(localDay(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
	});
});

describe("the MCP host's own calls", () => {
	test("follow the machine's switches and tool lists, and never reach a tool run in the service", async () => {
		const remote = new RemoteProxy({ endpoint: () => "http://127.0.0.1:9/mcp", token: async () => "t", forget: async () => undefined, account: () => "a" });
		const host = new McpHost("/nonexistent", { remote, enabledGroups: () => ["chat"] });
		expect(host.groupOn("kb")).toBe(false);
		expect(host.groupOn("chat")).toBe(true);
		const off = await host.serviceCall("kb", "remember", { topic: "t", fact: "f" });
		expect(off.isError).toBe(true);
		expect(off.content[0]).toMatchObject({ text: expect.stringMatching(/off on this machine/) });
		const local = await host.serviceCall("chat", "send_file", {});
		expect(local.isError).toBe(true);
		const unknown = await host.serviceCall("chat", "delete_messages", {});
		expect(unknown.content[0]).toMatchObject({ text: expect.stringMatching(/not a tool/) });
		host.endAll();
	});
});

describe("quick writes to the Knowledge Base in Chat", () => {
	const TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJhdWQiOiJjaGF0In0.c2lnY2hhdA"; // secret-approved: fake fixture
	let chat: FakeMcpApp;
	beforeAll(async () => {
		chat = await startFakeMcpApp();
		chat.accepted.add(TOKEN);
	});
	afterAll(async () => {
		await chat.close();
	});

	test("the Knowledge Base's links are of Chat's origin, Hành Trình's of its own", () => {
		const endpoint = (app: string) => `https://${app}.example/mcp`;
		expect(groupOrigin("kb", endpoint)).toBe("https://chat.example");
		expect(groupOrigin("hanhtrinh", endpoint)).toBe("https://hanhtrinh.example");
		expect(groupOrigin("kb", () => "not a url")).toBeUndefined();
	});

	test("/ghi and /nho call Chat's kb_save_note and kb_remember with tunelo's op_id, and link Chat's pages", async () => {
		const remote = new RemoteProxy({ endpoint: () => chat.url, token: async () => TOKEN, forget: async () => undefined, account: () => "a" });
		const host = new McpHost(mkdtempSync(join(tmpdir(), "tunelo-qw-")), { remote, ops: new OpLog(mkdtempSync(join(tmpdir(), "tunelo-qw-ops-"))) });
		const writer = new QuickWriter({
			groupOn: (group) => host.groupOn(group),
			serviceCall: (group, tool, args) => host.serviceCall(group, tool, args),
			serviceCallInternal: (group, tool, args) => host.serviceCallInternal(group, tool, args),
			appOrigin: () => "https://chat.example",
		});
		const note = await writer.write({ target: QuickWriteTarget.NOTE, text: "nội dung", title: "Tiêu đề" });
		expect(note).toMatchObject({ ok: true, link: "https://chat.example/kb/d/d2" });
		const memory = await writer.write({ target: QuickWriteTarget.MEMORY, text: "dùng Mac mini", title: "Máy" });
		expect(memory).toMatchObject({ ok: true, link: "https://chat.example/kb/d/m1", undoLink: "https://chat.example/kb/memory?undo=u1" });
		const sent = chat.calls.filter((c) => c.name.startsWith("kb_")).map((c) => [c.name, typeof (c.args as { op_id?: unknown }).op_id]);
		// The preview changes nothing: no op_id; the saving call and the memory carry one.
		expect(sent).toEqual([
			["kb_save_note", "undefined"],
			["kb_save_note", "string"],
			["kb_remember", "string"],
		]);
		host.endAll();
	});
});
