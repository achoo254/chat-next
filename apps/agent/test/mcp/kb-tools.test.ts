// The Knowledge Base through tunelo's MCP. It lives in Chat: its tools are
// called on Chat's server under Chat's names (kb_search) with Chat's token,
// while agents see the same names as before (kb_search, never kb_kb_search).
// The real token's scopes are checked first. Every write that acts asks the
// user on the device in every mode (bypass included), needs a session ticket
// and carries an op_id tunelo keeps on disk; kb_remember alone runs without a
// card, unless other people's messages came into the session.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Decision, PromptState } from "@achoo254/chat-proto/remote/remote";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { AppName } from "../../src/identity/session.ts";
import { needsApproval, sessionTool, toolGroup } from "../../src/mcp/groups.ts";
import { maskedAsRead } from "../../src/mcp/kb-memory-card.ts";
import { redact } from "../../src/mcp/redact.ts";
import { McpHost, type McpHostOptions } from "../../src/mcp/mcp-host.ts";
import { OpLog } from "../../src/mcp/op-log.ts";
import { RemoteProxy } from "../../src/mcp/remote-proxy.ts";
import { fakeProvider } from "../fake-provider.ts";
import { byCase, makeCore } from "../harness.ts";
import { type FakeMcpApp, startFakeMcpApp } from "../support/fake-mcp-app.ts";
import { textOf } from "../support/mcp-harness.ts";

const CHAT_TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJhdWQiOiJjaGF0In0.c2lnY2hhdA"; // secret-approved: fake fixture
const NOTE = { title: "Release checklist", markdown: "- tag\n- deploy\n- check the logs" };

describe("the Knowledge Base tools", () => {
	let chat: FakeMcpApp;
	beforeAll(async () => {
		chat = await startFakeMcpApp();
		chat.accepted.add(CHAT_TOKEN);
	});
	afterAll(async () => {
		await chat.close();
	});
	beforeEach(() => {
		chat.calls.length = 0;
		chat.seen.length = 0;
		chat.kbFails = 0;
		delete chat.kbMarkdown;
		delete chat.kbTitle;
	});

	const kbCalls = () => chat.calls.filter((c) => c.name.startsWith("kb_"));

	/** A proxy to the fake Chat, its token lacking `lacking` scopes; `asked` lists the scopes checked. */
	function proxy(lacking: readonly string[] = []) {
		const asked: { app: AppName; required: readonly string[] }[] = [];
		const endpoints: AppName[] = [];
		const remote = new RemoteProxy({
			endpoint: (app: AppName) => {
				endpoints.push(app);
				return chat.url;
			},
			token: async () => CHAT_TOKEN,
			forget: async () => undefined,
			account: () => "a",
			missingScopes: async (app, required) => {
				asked.push({ app, required });
				return required.filter((s) => lacking.includes(s));
			},
		});
		return { remote, asked, endpoints };
	}

	/** The host as the service wires it, with a core holding a Chat conversation's AI thread and an ordinary one. */
	async function setup(opts: { lacking?: readonly string[]; host?: Partial<McpHostOptions> } = {}) {
		const { core, work } = makeCore([fakeProvider()]);
		const { remote, asked, endpoints } = proxy(opts.lacking);
		const ops = new OpLog(mkdtempSync(join(tmpdir(), "tunelo-kb-ops-")));
		const host = new McpHost(work, {
			remote,
			ops,
			asksEveryWrite: (who) => core.asksEveryWrite(who),
			askWrite: (who, call, signal) => core.askWrite(who, call, signal),
			sessionDir: (who) => core.sessionDir(who),
			...opts.host,
		});
		const consent = { sensitive: false, projectSettings: false };
		const chatThread = await core.create({ provider: "fake", model: "", dir: work, text: "", consent, device: "phone", chat: { chatId: 7n, title: "Team", app: "" } });
		const plain = await core.create({ provider: "fake", model: "", dir: work, text: "", consent, device: "phone" });
		const ticket = host.tickets.issue(chatThread.id);
		const id = host.open("wss://tunnel.example", ticket);
		const pending = (threadId = chatThread.id) => byCase(core.snapshot(threadId), "approval").filter((c) => c.body.value.state === PromptState.PENDING);
		const stop = async () => {
			host.endAll();
			await core.stop();
		};
		return { core, host, ticket, id, chatThread, plain, pending, stop, asked, endpoints, ops };
	}

	test("keep the names agents knew: kb_search is the group kb's search, never kb_kb_search", () => {
		expect(toolGroup("kb")?.app).toBe("chat");
		expect(sessionTool("kb_search")).toMatchObject({ tool: "search" });
		expect(sessionTool("kb_kb_search")).toBeUndefined();
		expect(needsApproval("kb_search", { query: "x" })).toBe(false);
		expect(needsApproval("kb_save_note", NOTE)).toBe(false);
		expect(needsApproval("kb_save_note", { ...NOTE, confirm_token: "ct-1" })).toBe(true);
		for (const tool of ["kb_save_message", "kb_set_tags", "kb_trash", "kb_restore"]) expect(needsApproval(tool, { id: "d1" }), tool).toBe(true);
		expect(needsApproval("kb_remember", { topic: "x", fact: "y" })).toBe(false);
	});

	test("are listed as kb_* without op_id, and read the Knowledge Base on Chat's server with Chat's token after checking kb:read", async () => {
		const s = await setup();
		const offered = (await s.host.remoteTools(s.ticket)).tools.filter((t) => t.group === "kb");
		expect(offered.map((t) => t.exposed).sort()).toEqual(["kb_get_document", "kb_kit_get", "kb_kit_propose", "kb_kit_rollback", "kb_memory_apply", "kb_memory_index", "kb_memory_review", "kb_recent", "kb_remember", "kb_save_note", "kb_search", "kb_set_tags", "kb_trash"]);
		const save = offered.find((t) => t.exposed === "kb_save_note");
		expect(Object.keys((save?.inputSchema.properties as Record<string, unknown> | undefined) ?? {})).not.toContain("op_id");
		const propose = offered.find((t) => t.exposed === "kb_kit_propose");
		expect(Object.keys((propose?.inputSchema.properties as Record<string, unknown> | undefined) ?? {})).not.toContain("op_id");
		// A session names the plugin's folder instead of copying its files: dir offered, files no longer required.
		expect(Object.keys((propose?.inputSchema.properties as Record<string, unknown> | undefined) ?? {})).toContain("dir");
		expect(propose?.inputSchema.required).not.toContain("files");
		expect(propose?.description).toContain("Prefer dir");
		const get = offered.find((t) => t.exposed === "kb_kit_get");
		expect(Object.keys((get?.inputSchema.properties as Record<string, unknown> | undefined) ?? {})).toContain("dir");
		const found = await s.host.call(s.id, "kb", "search", { query: "deploy" });
		expect(found.isError).toBeUndefined();
		expect(textOf(found)).toContain("https://chat.example/kb/d/d1");
		expect(kbCalls().map((c) => c.name)).toEqual(["kb_search"]);
		expect(new Set(chat.seen)).toEqual(new Set([CHAT_TOKEN]));
		expect(s.endpoints).not.toContain("kb");
		expect(s.asked).toContainEqual({ app: "chat", required: ["kb:read"] });
		await s.stop();
	});

	test("without kb:read, list each tool saying to run tunelo login once, and send nothing", async () => {
		const s = await setup({ lacking: ["kb:read", "kb:write"] });
		const kbTools = (await s.host.remoteTools(s.ticket)).tools.filter((t) => t.group === "kb");
		expect(kbTools.length).toBeGreaterThan(0);
		expect(kbTools.every((t) => t.description.includes("kb:read") && t.description.includes("tunelo login"))).toBe(true);
		const answer = await s.host.call(s.id, "kb", "search", { query: "deploy" });
		expect(answer.isError).toBe(true);
		expect(textOf(answer)).toContain("lacks kb:read for Knowledge Base: run `tunelo login` once on the machine");
		expect(textOf(answer)).toContain("Máy này thiếu quyền kb:read cho Knowledge Base: chạy `tunelo login` một lần trên máy rồi thử lại.");
		expect(kbCalls()).toEqual([]);
		// Chat goes on as before.
		expect((await s.host.call(s.id, "chat", "list_chats", {})).isError).toBeUndefined();
		await s.stop();
	});

	test("a write without kb:write names that scope and is not sent", async () => {
		const s = await setup({ lacking: ["kb:write"], host: { askWrite: async () => true } });
		const answer = await s.host.call(s.id, "kb", "remember", { topic: "Máy", fact: "Mac mini" });
		expect(answer.isError).toBe(true);
		expect(textOf(answer)).toContain("lacks kb:write");
		expect(kbCalls()).toEqual([]);
		expect((await s.host.call(s.id, "kb", "search", { query: "x" })).isError).toBeUndefined();
		await s.stop();
	});

	test("save_note: the preview runs without a card; the saving call shows the note and its tag on a card and saves once allowed, with tunelo's op_id", async () => {
		const s = await setup();
		const preview = await s.host.call(s.id, "kb", "save_note", { ...NOTE, tag: "Vận hành" });
		expect(preview.isError).toBeUndefined();
		expect(textOf(preview)).toContain("ct-1");
		expect(s.pending()).toHaveLength(0);
		expect((kbCalls()[0]?.args as { op_id?: string }).op_id).toBeUndefined();

		// An op_id the AI sends is not the one that goes.
		const saving = s.host.call(s.id, "kb", "save_note", { ...NOTE, tag: "Vận hành", confirm_token: "ct-1", op_id: "ai-chosen" });
		await vi.waitFor(() => expect(s.pending()).toHaveLength(1));
		const card = s.pending()[0];
		if (!card) throw new Error("no card");
		expect(card.body.value.name).toBe("kb_save_note");
		expect(card.body.value.summary).toBe(`Save a private note «Release checklist» to your Knowledge Base, tagged «Vận hành»: ${NOTE.markdown}`);
		expect(card.body.value.write).toMatchObject({ tool: "kb_save_note", title: "Release checklist", space: "", collectionName: "Vận hành", visibility: "private", text: NOTE.markdown });
		expect(kbCalls().filter((c) => c.name === "kb_save_note" && (c.args as { confirm_token?: string }).confirm_token)).toHaveLength(0);
		s.core.respond(s.chatThread.id, card.id, card.revision, { decision: Decision.ALLOW }, "phone");
		const saved = await saving;
		expect(saved.isError).toBeUndefined();
		expect(textOf(saved)).toContain("https://chat.example/kb/d/d2");
		const sent = kbCalls().at(-1)?.args as { op_id?: string };
		expect(sent.op_id).toMatch(/^tunelo:/);
		expect(s.ops.list()).toEqual([expect.objectContaining({ opId: sent.op_id, tool: "kb save_note", state: "done" })]);
		await s.stop();
	});

	test("save_note: an older agent's space reads as the tag it asked for, with no lookup of collections", async () => {
		const s = await setup();
		const saving = s.host.call(s.id, "kb", "save_note", { ...NOTE, space: "Hạ tầng", confirm_token: "ct-1" });
		await vi.waitFor(() => expect(s.pending()).toHaveLength(1));
		const card = s.pending()[0];
		if (!card) throw new Error("no card");
		expect(card.body.value.summary).toBe(`Save a private note «Release checklist» to your Knowledge Base, tagged «Hạ tầng»: ${NOTE.markdown}`);
		expect(card.body.value.write).toMatchObject({ space: "", collectionName: "Hạ tầng" });
		expect(kbCalls().map((c) => c.name)).toEqual([]);
		s.core.respond(s.chatThread.id, card.id, card.revision, { decision: Decision.DENY }, "phone");
		expect((await saving).isError).toBe(true);
		await s.stop();
	});

	test("a session in bypass mode is still asked for every Knowledge Base write, and nothing runs when the user says no", async () => {
		const askWrite = vi.fn(async () => false);
		const s = await setup({ host: { sessionBypassed: () => true, askWrite } });
		const id = s.host.open("wss://tunnel.example", s.host.tickets.issue(s.plain.id));
		for (const [tool, args] of [
			["trash", { id: "d1" }],
			["set_tags", { id: "d1", tags: ["a"] }],
			["save_note", { ...NOTE, confirm_token: "ct-1" }],
		] as const) {
			const answer = await s.host.call(id, "kb", tool, args);
			expect(answer.isError, tool).toBe(true);
			expect(textOf(answer)).toMatch(/not approved/);
		}
		expect(askWrite).toHaveBeenCalledTimes(3);
		expect(kbCalls().filter((c) => ["kb_trash", "kb_set_tags", "kb_save_note"].includes(c.name))).toEqual([]);
		// Other apps' writes keep skipping the card in bypass mode.
		expect((await s.host.call(id, "chat", "send_message", { chat_id: 7, text: "hi" })).isError).toBeUndefined();
		expect(askWrite).toHaveBeenCalledTimes(3);
		await s.stop();
	});

	test("the card of a trash names the document, and once allowed the trash runs", async () => {
		const s = await setup();
		const id = s.host.open("wss://tunnel.example", s.host.tickets.issue(s.plain.id));
		const trashing = s.host.call(id, "kb", "trash", { id: "d1" });
		await vi.waitFor(() => expect(s.pending(s.plain.id)).toHaveLength(1));
		const card = s.pending(s.plain.id)[0];
		if (!card) throw new Error("no card");
		expect(card.body.value.summary).toBe("Move «Deploy notes» to the trash (restorable for 30 days)");
		expect(card.body.value.write).toMatchObject({ tool: "kb_trash", title: "Deploy notes", url: "https://chat.example/kb/d/d1" });
		s.core.respond(s.plain.id, card.id, card.revision, { decision: Decision.ALLOW }, "phone");
		expect((await trashing).isError).toBeUndefined();
		expect(kbCalls().map((c) => c.name)).toContain("kb_trash");
		await s.stop();
	});

	test("a client without a ticket never writes, local writes on or not, and does not see the writes", async () => {
		const s = await setup({ host: { localWrites: () => true, askWrite: async () => true } });
		const id = s.host.open("wss://tunnel.example");
		for (const [tool, args] of [
			["save_note", { ...NOTE, confirm_token: "ct-1" }],
			["remember", { topic: "x", fact: "y" }],
			["trash", { id: "d1" }],
		] as const) {
			const answer = await s.host.call(id, "kb", tool, args);
			expect(answer.isError, tool).toBe(true);
			expect(textOf(answer)).toMatch(/only from a session tunelo opened/);
		}
		expect(kbCalls()).toEqual([]);
		expect((await s.host.call(id, "kb", "search", { query: "x" })).isError).toBeUndefined();
		const listed = (await s.host.remoteTools()).tools.filter((t) => t.group === "kb").map((t) => t.name);
		expect(listed).not.toContain("save_note");
		expect(listed).not.toContain("remember");
		expect(listed).toContain("search");
		await s.stop();
	});

	test("a confirm_token is no approval: without the user's yes the saving call is refused and not sent", async () => {
		const s = await setup({ host: { askWrite: async () => false } });
		const id = s.host.open("wss://tunnel.example", s.host.tickets.issue(s.plain.id));
		const answer = await s.host.call(id, "kb", "save_note", { ...NOTE, confirm_token: "ct-1" });
		expect(textOf(answer)).toMatch(/not approved/);
		expect(kbCalls()).toEqual([]);
		await s.stop();
	});

	test("remember runs without a card, but asks once other people's messages came into the session", async () => {
		let others = false;
		const askWrite = vi.fn(async () => false);
		const s = await setup({ host: { askWrite, memoryNeedsApproval: () => others } });
		const done = await s.host.call(s.id, "kb", "remember", { topic: "Máy", fact: "Mac mini" });
		expect(done.isError).toBeUndefined();
		expect(textOf(done)).toContain("https://chat.example/kb/memory?undo=u1");
		expect(askWrite).not.toHaveBeenCalled();
		others = true;
		const refused = await s.host.call(s.id, "kb", "remember", { topic: "Máy", fact: "Mac mini 2" });
		expect(textOf(refused)).toContain("did not approve");
		expect(askWrite).toHaveBeenCalledTimes(1);
		expect(kbCalls().filter((c) => c.name === "kb_remember")).toHaveLength(1);
		await s.stop();
	});

	test("a plugin proposal runs without a card with tunelo's op_id, but asks once other people's messages came in; a rollback always asks", async () => {
		let others = false;
		const askWrite = vi.fn(async () => false);
		const s = await setup({ host: { askWrite, memoryNeedsApproval: () => others } });
		const proposal = { name: "sample-kit", summary: "Adds a step", files: [{ path: ".claude-plugin/plugin.json", content: "{}" }] };
		expect((await s.host.call(s.id, "kb", "kit_propose", proposal)).isError).toBeUndefined();
		expect(askWrite).not.toHaveBeenCalled();
		const sent = kbCalls().filter((c) => c.name === "kb_kit_propose");
		expect(sent).toHaveLength(1);
		expect((sent[0]?.args as { op_id?: string } | undefined)?.op_id).toMatch(/^tunelo:/);
		others = true;
		expect(textOf(await s.host.call(s.id, "kb", "kit_propose", { ...proposal, summary: "Another step" }))).toContain("did not approve");
		others = false;
		expect(textOf(await s.host.call(s.id, "kb", "kit_rollback", { name: "sample-kit", to_version: "1.0.1" }))).toMatch(/not approved/);
		expect(askWrite).toHaveBeenCalledTimes(2);
		expect(kbCalls().filter((c) => c.name === "kb_kit_rollback")).toEqual([]);
		await s.stop();
	});

	describe("a plugin named by its folder", () => {
		/** The host with a session working in `work`, nothing sensitive, and a home of its own. */
		const folderSetup = (host: Partial<McpHostOptions> = {}) =>
			setup({ host: { isSensitive: () => false, home: mkdtempSync(join(tmpdir(), "tunelo-kit-home-")), memoryNeedsApproval: () => false, ...host } }).then((s) => {
				const sessionDir = s.core.sessionDir(s.chatThread.id) ?? "";
				return { ...s, sessionDir };
			});

		/** A plugin folder `sample-kit` inside `root`, with a script. */
		const pluginIn = (root: string): string => {
			const dir = join(root, `sample-kit-${Math.random().toString(36).slice(2, 8)}`);
			mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
			mkdirSync(join(dir, "scripts"));
			writeFileSync(join(dir, ".claude-plugin", "plugin.json"), '{"name":"sample-kit"}');
			writeFileSync(join(dir, "scripts", "run.sh"), "#!/bin/sh\n");
			chmodSync(join(dir, "scripts", "run.sh"), 0o755);
			return dir;
		};

		test("kb_kit_propose reads the folder and sends its files without dir", async () => {
			const s = await folderSetup();
			const dir = pluginIn(s.sessionDir);
			const answer = await s.host.call(s.id, "kb", "kit_propose", { name: "sample-kit", summary: "Adds a step", dir });
			expect(answer.isError).toBeUndefined();
			const sent = kbCalls().filter((c) => c.name === "kb_kit_propose");
			expect(sent).toHaveLength(1);
			const args = sent[0]?.args as Record<string, unknown>;
			expect(args).not.toHaveProperty("dir");
			expect(args.files).toEqual([
				{ path: ".claude-plugin/plugin.json", content: '{"name":"sample-kit"}', encoding: "utf8", executable: false },
				{ path: "scripts/run.sh", content: "#!/bin/sh\n", encoding: "utf8", executable: process.platform !== "win32" },
			]);
			await s.stop();
		});

		test("kb_kit_propose sends nothing for a folder outside the allowed ones, with both dir and files, or without a session ticket", async () => {
			const s = await folderSetup();
			const outside = pluginIn(mkdtempSync(join(tmpdir(), "tunelo-kit-outside-")));
			expect(textOf(await s.host.call(s.id, "kb", "kit_propose", { name: "sample-kit", summary: "x", dir: outside }))).toContain("outside");
			const inside = pluginIn(s.sessionDir);
			expect(textOf(await s.host.call(s.id, "kb", "kit_propose", { name: "sample-kit", summary: "x", dir: inside, files: [] }))).toContain("not both");
			writeFileSync(join(inside, ".env"), "TOKEN=x");
			expect(textOf(await s.host.call(s.id, "kb", "kit_propose", { name: "sample-kit", summary: "x", dir: inside }))).toContain("env file");
			const local = s.host.open("wss://tunnel.example");
			expect((await s.host.call(local, "kb", "kit_get", { name: "sample-kit", dir: join(s.sessionDir, "fresh") })).isError).toBe(true);
			expect(kbCalls()).toEqual([]);
			await s.stop();
		});

		test("a folder in a trusted or pinned folder of the machine is allowed", async () => {
			const pinned = mkdtempSync(join(tmpdir(), "tunelo-kit-pinned-"));
			const s = await folderSetup({ machineDirs: () => [pinned] });
			expect((await s.host.call(s.id, "kb", "kit_propose", { name: "sample-kit", summary: "x", dir: pluginIn(pinned) })).isError).toBeUndefined();
			await s.stop();
		});

		test("kb_kit_get writes the version into a new folder and answers the paths, not the content", async () => {
			const s = await folderSetup();
			const dir = join(s.sessionDir, "fresh-kit");
			const answer = await s.host.call(s.id, "kb", "kit_get", { name: "sample-kit", dir });
			expect(answer.isError).toBeUndefined();
			expect((kbCalls().find((c) => c.name === "kb_kit_get")?.args as Record<string, unknown>) ?? {}).not.toHaveProperty("dir");
			const out = JSON.parse(textOf(answer)) as Record<string, unknown>;
			expect(out).toMatchObject({ dir, written: [".claude-plugin/plugin.json", "scripts/run.sh", "assets/icon.bin"], scope: "global" });
			expect(out).not.toHaveProperty("files");
			expect(readFileSync(join(dir, "assets", "icon.bin"))).toEqual(Buffer.from([0, 1, 2, 255]));
			if (process.platform !== "win32") expect(statSync(join(dir, "scripts", "run.sh")).mode & 0o100).not.toBe(0);
			await s.stop();
		});

		test("kb_kit_get refuses a folder holding files and calls nothing", async () => {
			const s = await folderSetup();
			const used = pluginIn(s.sessionDir);
			expect(textOf(await s.host.call(s.id, "kb", "kit_get", { name: "sample-kit", dir: used }))).toContain("not empty");
			expect(kbCalls()).toEqual([]);
			await s.stop();
		});

		test("in a session holding other people's messages, kb_kit_get into a folder asks the user first", async () => {
			const askWrite = vi.fn(async () => false);
			const s = await folderSetup({ askWrite, memoryNeedsApproval: () => true });
			const dir = join(s.sessionDir, "asked-kit");
			expect(textOf(await s.host.call(s.id, "kb", "kit_get", { name: "sample-kit", dir }))).toContain("nothing was written");
			expect(askWrite).toHaveBeenCalledTimes(1);
			expect(existsSync(dir)).toBe(false);
			// Without dir it is a plain read, never asked about.
			expect((await s.host.call(s.id, "kb", "kit_get", { name: "sample-kit" })).isError).toBeUndefined();
			expect(askWrite).toHaveBeenCalledTimes(1);
			await s.stop();
		});
	});

	test("a write whose answer was lost goes again with the same op_id, after a restart too; a write done is new next time", async () => {
		const opsDir = mkdtempSync(join(tmpdir(), "tunelo-kb-ops-restart-"));
		const s = await setup({ host: { ops: new OpLog(opsDir) } });
		chat.kbFails = 1;
		const lost = await s.host.call(s.id, "kb", "remember", { topic: "Máy", fact: "Mac mini" });
		expect(lost.isError).toBe(true);
		const first = (kbCalls().at(-1)?.args as { op_id?: string }).op_id;
		expect(first).toMatch(/^tunelo:/);

		// The service starts again: a new host reads the same file.
		s.host.endAll();
		const { remote } = proxy();
		const again = new McpHost(mkdtempSync(join(tmpdir(), "tunelo-kb-host-")), { remote, ops: new OpLog(opsDir) });
		const ticket = again.tickets.issue(s.chatThread.id);
		const id = again.open("wss://tunnel.example", ticket);
		expect((await again.call(id, "kb", "remember", { topic: "Máy", fact: "Mac mini" })).isError).toBeUndefined();
		expect((kbCalls().at(-1)?.args as { op_id?: string }).op_id).toBe(first);
		// Done: the same fact told again later is a new write.
		await again.call(id, "kb", "remember", { topic: "Máy", fact: "Mac mini" });
		expect((kbCalls().at(-1)?.args as { op_id?: string }).op_id).not.toBe(first);
		again.endAll();
		await s.stop();
	});

	const CHECK = {
		changes: [
			{
				kind: "remove_line",
				topic_id: "t1",
				topic: "Máy tính",
				version: 3,
				lines: [1],
				before: ["- 2026-01-05: Dùng MacBook Pro M1."],
				reason: "trùng",
				evidence: [{ topic_id: "t1", version: 3, line: 2, text: "- 2026-03-10: Dùng MacBook Pro M1." }],
			},
			{ kind: "merge_topics", topic_id: "t1", topic: "Máy tính", version: 3, source_topic_id: "t2", source_topic: "Máy móc", source_version: 1, reason: "cùng chủ đề" },
		],
	};

	test("the memory check's apply asks on the device in bypass mode too, with every change on the card, and is not sent when refused", async () => {
		const askWrite = vi.fn(async () => false);
		const s = await setup({ host: { sessionBypassed: () => true, askWrite } });
		const id = s.host.open("wss://tunnel.example", s.host.tickets.issue(s.plain.id));
		const review = await s.host.call(id, "kb", "memory_review", {});
		expect(review.isError).toBeUndefined();
		expect(askWrite).not.toHaveBeenCalled();
		const refused = await s.host.call(id, "kb", "memory_apply", CHECK);
		expect(textOf(refused)).toMatch(/not approved/);
		expect(askWrite).toHaveBeenCalledTimes(1);
		expect(kbCalls().map((c) => c.name)).toEqual(["kb_memory_review"]);
		const call = (askWrite.mock.calls[0] as unknown as [string, { name: string; card?: { summary: string; write: { tool: string; text?: string } } }])[1];
		expect(call.name).toBe("kb_memory_apply");
		expect(call.card?.summary).toBe(
			"Change your AI memory (2 changes, undoable for 24 hours): 1. remove «Máy tính» line 1 (- 2026-01-05: Dùng MacBook Pro M1.) (trùng; evidence: - 2026-03-10: Dùng MacBook Pro M1.); 2. merge topics «Máy móc» into «Máy tính» (cùng chủ đề)",
		);
		expect(JSON.parse(call.card?.write.text ?? "")).toEqual({
			changes: [
				{
					kind: "remove_line",
					topic: "Máy tính",
					lines: [{ line: 1, text: "- 2026-01-05: Dùng MacBook Pro M1." }],
					after: "",
					sourceTopic: "",
					reason: "trùng",
					evidence: [{ topic: "Máy tính", line: 2, text: "- 2026-03-10: Dùng MacBook Pro M1." }],
				},
				{ kind: "merge_topics", topic: "Máy tính", lines: [], after: "", sourceTopic: "Máy móc", reason: "cùng chủ đề", evidence: [] },
			],
		});
		await s.stop();
	});

	test("the memory check's card names a topic's new scope, and a scope it could not show as it is never reaches the user", async () => {
		const askWrite = vi.fn(async () => false);
		const s = await setup({ host: { askWrite } });
		const id = s.host.open("wss://tunnel.example", s.host.tickets.issue(s.plain.id));
		const scoped = (scope: { repo?: string; machine?: string }) => ({
			changes: [{ kind: "set_scope", topic_id: "t1", topic: "Xcode trên Mac", version: 2, scope, reason: "chỉ đúng cho máy Mac" }],
		});
		const refused = await s.host.call(id, "kb", "memory_apply", scoped({ machine: "mac\u200bmini" }));
		expect(textOf(refused)).toContain("nothing was applied");
		expect(askWrite).not.toHaveBeenCalled();

		await s.host.call(id, "kb", "memory_apply", scoped({ machine: "mac-mini" }));
		expect(askWrite).toHaveBeenCalledTimes(1);
		const call = (askWrite.mock.calls[0] as unknown as [string, { card?: { summary: string; write: { text?: string } } }])[1];
		expect(call.card?.summary).toBe("Change your AI memory (1 change, undoable for 24 hours): 1. set the scope of «Xcode trên Mac» to the machine mac-mini (chỉ đúng cho máy Mac)");
		expect(JSON.parse(call.card?.write.text ?? "")).toEqual({
			changes: [{ kind: "set_scope", topic: "Xcode trên Mac", lines: [], after: "", sourceTopic: "", scope: { repo: "", machine: "mac-mini" }, reason: "chỉ đúng cho máy Mac", evidence: [] }],
		});
		expect(kbCalls()).toEqual([]);
		await s.stop();
	});

	test("the memory check's card shows every text whole, and a batch it could not show as it is never reaches the user or Chat", async () => {
		const askWrite = vi.fn(async () => false);
		const s = await setup({ host: { askWrite } });
		const id = s.host.open("wss://tunnel.example", s.host.tickets.issue(s.plain.id));
		const rewrite = (after: string, kind = "rewrite_line") => ({
			changes: [{ kind, topic_id: "t1", topic: "Máy tính", version: 3, lines: [1], before: ["- 2026-01-05: Dùng MacBook Pro M1."], after, reason: "gọn hơn" }],
		});
		// Shaped like a JWT, which redact() hides: built here so no token-shaped literal sits in the source.
		const tokenShaped = ["ey", "J", "x".repeat(16)].join("");
		for (const [what, input] of [
			["an unknown kind", rewrite("Dùng Mac mini.", "__proto__")],
			["a bidi control", rewrite("Dùng Mac\u202e mini.")],
			["a zero-width space", rewrite("Dùng\u200bMac mini.")],
			["a value shaped like a secret", rewrite(`Mã là ${tokenShaped}`)],
			["no change", { changes: [] }],
		] as const) {
			const answer = await s.host.call(id, "kb", "memory_apply", input);
			expect(answer.isError, what).toBe(true);
			expect(textOf(answer), what).toContain("nothing was applied");
		}
		expect(askWrite).not.toHaveBeenCalled();
		expect(kbCalls()).toEqual([]);

		// A long fact is on the card whole, exactly as it would be written.
		const long = `Dùng Mac mini M4 ${"rất ".repeat(400)}ổn.`;
		await s.host.call(id, "kb", "memory_apply", rewrite(long));
		expect(askWrite).toHaveBeenCalledTimes(1);
		const call = (askWrite.mock.calls[0] as unknown as [string, { card?: { summary: string; write: { text?: string } } }])[1];
		const card = JSON.parse(call.card?.write.text ?? "") as { changes: { after: string }[] };
		expect(card.changes[0]?.after).toBe(long);
		expect(call.card?.summary).toContain(long);
		await s.stop();
	});

	test("the memory check's apply runs once allowed, as the exact call shown, with tunelo's op_id; a client without a ticket never applies it", async () => {
		const s = await setup();
		const applying = s.host.call(s.id, "kb", "memory_apply", CHECK);
		await vi.waitFor(() => expect(s.pending()).toHaveLength(1));
		const card = s.pending()[0];
		if (!card) throw new Error("no card");
		expect(card.body.value.write).toMatchObject({ tool: "kb_memory_apply" });
		s.core.respond(s.chatThread.id, card.id, card.revision, { decision: Decision.ALLOW }, "phone");
		const done = await applying;
		expect(textOf(done)).toContain("https://chat.example/kb/memory?undo=b1&review=1");
		const sent = kbCalls().at(-1);
		expect(sent?.name).toBe("kb_memory_apply");
		expect((sent?.args as { op_id?: string; changes?: unknown }).op_id).toMatch(/^tunelo:/);
		expect((sent?.args as { changes?: unknown }).changes).toEqual(CHECK.changes);

		const plain = s.host.open("wss://tunnel.example");
		expect(textOf(await s.host.call(plain, "kb", "memory_apply", CHECK))).toMatch(/only from a session tunelo opened/);
		expect(kbCalls().filter((c) => c.name === "kb_memory_apply")).toHaveLength(1);
		await s.stop();
	});

	test("the memory check sends Chat each line the AI read masked as stored, while its card shows it masked; a quote it never read stays as sent", async () => {
		const s = await setup();
		// A Bearer value, which redact() hides: built here so no secret-shaped literal sits in the source.
		const secret = ["Bearer", "abc123".repeat(3)].join(" ");
		const line = `- 2026-12-05: Gọi BFF với ${secret} từ máy 174.`;
		chat.kbMarkdown = [line, line, "- 2026-12-06: Đã đổi khoá."].join("\n");
		// Chat matches the title too, which the AI read masked as well.
		chat.kbTitle = `${secret} của BFF`;
		const masked = "- 2026-12-05: Gọi BFF với Bearer [hidden] từ máy 174.";
		const check = (before: string) => ({
			changes: [
				{
					kind: "remove_line",
					topic_id: "t9",
					topic: "Bearer [hidden] của BFF",
					version: 2,
					lines: [2],
					before: [before],
					reason: "lặp nguyên văn",
					evidence: [{ topic_id: "t9", version: 2, line: 1, text: masked }],
				},
			],
		});
		const allow = async (input: Record<string, unknown>) => {
			const applying = s.host.call(s.id, "kb", "memory_apply", input);
			await vi.waitFor(() => expect(s.pending()).toHaveLength(1));
			const card = s.pending()[0];
			if (!card) throw new Error("no card");
			expect(card.body.value.write?.text ?? "").not.toContain("abc123");
			s.core.respond(s.chatThread.id, card.id, card.revision, { decision: Decision.ALLOW }, "phone");
			await applying;
			return kbCalls().filter((c) => c.name === "kb_memory_apply").at(-1)?.args as { changes: { topic: string; before: string[]; evidence: { text: string }[] }[] };
		};

		const sent = await allow(check(masked));
		expect(sent.changes[0]?.before).toEqual([line]);
		expect(sent.changes[0]?.evidence[0]?.text).toBe(line);
		expect(sent.changes[0]?.topic).toBe(`${secret} của BFF`);

		// Masking the stored line does not give this quote: it goes as the AI sent it, and Chat refuses it.
		const other = "- 2026-12-05: Gọi BFF với Bearer [hidden] từ máy khác.";
		const kept = await allow(check(other));
		expect(kept.changes[0]?.before).toEqual([other]);
		await s.stop();
	});

	test("a line is masked as the AI read it in Chat's JSON, where Go writes < as \\u003c and the value after Bearer is then not hidden", () => {
		const value = "abc123".repeat(3);
		expect(maskedAsRead(`Header Bearer <odsk_> then Bearer ${value} end`, (json) => redact(json))).toBe("Header Bearer <odsk_> then Bearer [hidden] end");
		expect(redact(`Header Bearer <odsk_> then Bearer ${value} end`)).toBe("Header Bearer [hidden] then Bearer [hidden] end");
	});

	test("never offer a session the memory sync's report, which only the service calls, with Chat's token", async () => {
		const s = await setup();
		const offered = (await s.host.remoteTools(s.ticket)).tools.filter((t) => t.group === "kb").map((t) => t.exposed);
		expect(offered).not.toContain("kb_memory_sync_report");
		expect(sessionTool("kb_memory_sync_report")).toBeUndefined();
		const refused = await s.host.call(s.id, "kb", "memory_sync_report", { machine: "pc-1", stage: "seen" });
		expect(refused.isError).toBe(true);
		expect(kbCalls()).toEqual([]);
		const answer = await s.host.serviceCallInternal("kb", "memory_sync_report", { machine: "pc-1", stage: "seen", want_lease: true });
		expect(answer.isError).toBeUndefined();
		expect(textOf(answer)).toBe(JSON.stringify({ lease: true }));
		expect(kbCalls().map((c) => c.name)).toEqual(["kb_memory_sync_report"]);
		expect(s.asked.at(-1)).toEqual({ app: "chat", required: ["kb:write"] });
		await s.stop();
	});

	test("never offer a session the intelligence sources tools, which only the service reads and reports with Chat's token", async () => {
		const s = await setup();
		const offered = (await s.host.remoteTools(s.ticket)).tools.filter((t) => t.group === "kb").map((t) => t.exposed);
		for (const tool of ["kb_intel_sources_read", "kb_intel_sources_report", "kb_intel_sources_import"]) {
			expect(offered).not.toContain(tool);
			expect(sessionTool(tool)).toBeUndefined();
		}
		const refused = await s.host.call(s.id, "kb", "intel_sources_read", { machine_id: 1 });
		expect(refused.isError).toBe(true);
		expect(kbCalls()).toEqual([]);
		const read = await s.host.serviceCallInternal("kb", "intel_sources_read", { machine_id: 1 });
		expect(read.isError).toBeUndefined();
		expect(textOf(read)).toContain('"reader":true');
		const report = await s.host.serviceCallInternal("kb", "intel_sources_report", { machine_id: 1, sources: [{ chat_id: 7, seen_seq: 4, state: "ok" }], op_id: "tunelo:look" });
		expect(textOf(report)).toBe(JSON.stringify({ updated: 1 }));
		expect(kbCalls().map((c) => c.name)).toEqual(["kb_intel_sources_read", "kb_intel_sources_report"]);
		expect(s.asked.at(-1)).toEqual({ app: "chat", required: ["kb:write"] });
		await s.stop();
	});
});

describe("the op log", () => {
	test("reads a write left pending as unknown, reuses its id for the same arguments only, and drops old entries", () => {
		const dir = mkdtempSync(join(tmpdir(), "tunelo-op-log-"));
		let now = 1_000;
		const log = new OpLog(dir, () => now);
		const id = log.begin("kb trash", { id: "d1" });
		// tunelo stops before the answer: the next process sees it as unknown.
		const next = new OpLog(dir, () => now);
		expect(next.list()).toEqual([expect.objectContaining({ opId: id, state: "unknown" })]);
		expect(next.begin("kb trash", { id: "d2" })).not.toBe(id);
		expect(next.begin("kb trash", { id: "d1", op_id: "x" })).toBe(id);
		next.finish(id, true);
		expect(next.begin("kb trash", { id: "d1" })).not.toBe(id);
		// A two-step tool's new confirm_token is the same write.
		const save = next.begin("kb save_note", { title: "t", markdown: "m", confirm_token: "a" });
		expect(next.begin("kb save_note", { title: "t", markdown: "m", confirm_token: "b" })).toBe(save);
		now += 8 * 24 * 60 * 60_000;
		next.begin("kb trash", { id: "d3" });
		expect(next.list().map((e) => e.tool)).toEqual(["kb trash"]);
	});
});
