// The chat intel sources live in Chat's Knowledge Base: the client asks for
// them with the machine's id and reports a look in one call; the list a
// machine kept on its own before is read as far as it goes and renamed once
// handed over; and the device frames of before are refused as unsupported.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ErrorReason } from "@achoo254/chat-proto/remote/remote";
import { afterEach, describe, expect, test } from "vitest";
import { ConfigStore } from "../../src/config.ts";
import { IntelSourcesClient, machineIdOf, NotReader } from "../../src/chat-intel/intel-sources.ts";
import { CHAT_INTEL_FILE, LegacyIntelStore, MIGRATED_SUFFIX } from "../../src/chat-intel/intel-store.ts";
import { fakeProvider, type FakeLog } from "../fake-provider.ts";
import { makeCore, tempDir } from "../harness.ts";
import { pairedDevice } from "../support/device-link.ts";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const json = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const failure = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

describe("the sources in Chat", () => {
	test("reads with the machine's id and keeps only well-formed sources; a machine not chosen gets none", async () => {
		const calls: [string, Record<string, unknown>][] = [];
		let reader = true;
		const client = new IntelSourcesClient(async (tool, args) => {
			calls.push([tool, args]);
			return json({
				reader,
				sources: [
					{ chat_id: 7, title: "CTI", app: "telegram", seen_seq: 12, state: "ok", hidden_from_ai: false },
					{ chat_id: 8, title: "Ẩn", app: "telegram", seen_seq: null, state: "hidden", hidden_from_ai: true },
					{ chat_id: -1, title: "bad" },
				],
			});
		}, () => 42);
		expect(await client.read()).toEqual({
			reader: true,
			sources: [
				{ chatId: "7", title: "CTI", app: "telegram", seenSeq: 12, state: "ok", hiddenFromAi: false },
				{ chatId: "8", title: "Ẩn", app: "telegram", seenSeq: null, state: "hidden", hiddenFromAi: true },
			],
		});
		expect(calls[0]).toEqual(["intel_sources_read", { machine_id: 42 }]);
		reader = false;
		expect(await client.read()).toEqual({ reader: false, sources: [] });
	});

	test("reports a look in one call with an op id, and says when another machine was chosen", async () => {
		const calls: Record<string, unknown>[] = [];
		let answer = json({ updated: 2 });
		const client = new IntelSourcesClient(async (_tool, args) => {
			calls.push(args);
			return answer;
		}, () => 42);
		await client.report([
			{ chatId: "7", seenSeq: 30, state: "ok" },
			{ chatId: "9", seenSeq: null, state: "error", error: "chat_failed" },
		]);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ machine_id: 42, sources: [{ chat_id: 7, seen_seq: 30, state: "ok" }, { chat_id: 9, seen_seq: null, state: "error", error: "chat_failed" }] });
		expect(String(calls[0]?.op_id)).toMatch(/^tunelo:intel-look-/);
		answer = failure("kb_intel_not_reader: this machine is not the chosen reader");
		await expect(client.report([])).rejects.toBeInstanceOf(NotReader);
	});

	test("an unregistered machine asks nothing", async () => {
		let called = false;
		const client = new IntelSourcesClient(async () => {
			called = true;
			return json({});
		}, () => undefined);
		await expect(client.read()).rejects.toThrow(/not registered/);
		expect(called).toBe(false);
		expect(machineIdOf(undefined)).toBeUndefined();
		expect(machineIdOf("0")).toBeUndefined();
		expect(machineIdOf("abc")).toBeUndefined();
		expect(machineIdOf("123")).toBe(123);
	});
});

describe("the former local list", () => {
	test("a broken file gives the entries that still read, and an unreadable one gives none", () => {
		const dir = tempDir("chat-intel-");
		writeFileSync(join(dir, CHAT_INTEL_FILE), JSON.stringify({ sources: [{ chatId: "5", title: "ok", lastSeenSeq: 9 }, { chatId: "0" }, { chatId: "5" }, 3, { chatId: "x1" }] }));
		expect(new LegacyIntelStore(dir).load()).toEqual([{ chatId: "5", title: "ok", app: "", seenSeq: 9 }]);
		writeFileSync(join(dir, CHAT_INTEL_FILE), "{ not json");
		const lines: string[] = [];
		expect(new LegacyIntelStore(dir, (l) => lines.push(l)).load()).toEqual([]);
		expect(lines.join("\n")).toContain("not valid JSON");
	});

	test("retiring renames the file, which is then never read again", () => {
		const dir = tempDir("chat-intel-");
		writeFileSync(join(dir, CHAT_INTEL_FILE), JSON.stringify({ sources: [{ chatId: "5", title: "ok" }] }));
		const store = new LegacyIntelStore(dir);
		store.retire();
		expect(existsSync(join(dir, CHAT_INTEL_FILE))).toBe(false);
		expect(existsSync(join(dir, `${CHAT_INTEL_FILE}${MIGRATED_SUFFIX}`))).toBe(true);
		expect(store.load()).toEqual([]);
	});
});

describe("chat intel over the device link", () => {
	test("the frames of before are refused as unsupported: the list lives in Chat now", async () => {
		const log: FakeLog = { starts: [], sent: [], closed: 0 };
		const { core, audit } = makeCore([fakeProvider("fake", log)]);
		cleanup.push(() => core.stop());
		const link = await pairedDevice({ core, audit, config: new ConfigStore(tempDir("cfg-")) });
		for (const [n, body] of [
			["1", { case: "chatIntelList", value: {} }],
			["2", { case: "chatIntelSet", value: { chatId: 5n, title: "CTI", app: "telegram" } }],
			["3", { case: "chatIntelRemove", value: { chatId: 5n } }],
		] as const) {
			const answer = await link.request(n, body);
			expect(answer.body.case === "error" ? answer.body.value.reason : undefined).toBe(ErrorReason.UNSUPPORTED_REQUEST);
		}
		link.close();
	});
});
