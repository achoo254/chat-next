// The chat intel sources: a list kept on the machine only. Devices manage it
// over the sealed link (ChatIntelList, ChatIntelSet, ChatIntelRemove, answered
// with ChatIntelState); it survives a restart, a hand-broken file is read as
// far as it goes, and a write that fails leaves the list as it was.
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ErrorCode } from "@achoo254/chat-proto/remote/remote";
import { afterEach, describe, expect, test } from "vitest";
import { ConfigStore } from "../../src/config.ts";
import { IntelSources, MAX_INTEL_SOURCES } from "../../src/chat-intel/intel-sources.ts";
import { CHAT_INTEL_FILE, IntelStore } from "../../src/chat-intel/intel-store.ts";
import { fakeProvider, type FakeLog } from "../fake-provider.ts";
import { makeCore, tempDir } from "../harness.ts";
import { pairedDevice } from "../support/device-link.ts";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

function sources(dir = tempDir("chat-intel-")) {
	const store = new IntelStore(dir);
	return { dir, store, intel: new IntelSources(store, () => 1_000) };
}

describe("intel sources", () => {
	test("a chat is added once, its title refreshed, and it is removed", () => {
		const { intel } = sources();
		expect(intel.set({ chatId: 7n, title: " Cyber Threat Intelligence ", app: "Telegram" })).toEqual([{ chatId: "7", title: "Cyber Threat Intelligence", app: "telegram", state: "active" }]);
		expect(intel.set({ chatId: 7n, title: "CTI VN", app: "telegram" })).toEqual([{ chatId: "7", title: "CTI VN", app: "telegram", state: "active" }]);
		// An empty title keeps the one saved.
		expect(intel.set({ chatId: 7n, title: "", app: "telegram" })[0]?.title).toBe("CTI VN");
		expect(intel.remove(7n)).toEqual([]);
		expect(intel.remove(7n)).toEqual([]);
	});

	test("the list survives a restart and the file is owner-only", () => {
		const { dir, intel } = sources();
		intel.set({ chatId: 9n, title: "Nhóm", app: "telegram" });
		const again = new IntelSources(new IntelStore(dir));
		expect(again.list()).toEqual([{ chatId: "9", title: "Nhóm", app: "telegram", state: "active" }]);
		expect(statSync(join(dir, CHAT_INTEL_FILE)).mode & 0o077).toBe(0);
	});

	test("a broken file gives the entries that still read, and an unreadable one gives none", () => {
		const dir = tempDir("chat-intel-");
		writeFileSync(join(dir, CHAT_INTEL_FILE), JSON.stringify({ sources: [{ chatId: "5", title: "ok" }, { chatId: "0" }, { chatId: "5" }, 3, { chatId: "x1" }] }));
		expect(new IntelStore(dir).load().map((s) => s.chatId)).toEqual(["5"]);
		writeFileSync(join(dir, CHAT_INTEL_FILE), "{ not json");
		const lines: string[] = [];
		expect(new IntelStore(dir, (l) => lines.push(l)).load()).toEqual([]);
		expect(lines.join("\n")).toContain("not valid JSON");
	});

	test("bad input is refused and the count is capped", () => {
		const { intel } = sources();
		expect(() => intel.set({ chatId: 0n, title: "", app: "" })).toThrow(/positive/);
		expect(() => intel.set({ chatId: 3n, title: "x", app: "Bad App!" })).toThrow(/app/);
		for (let i = 1; i <= MAX_INTEL_SOURCES; i++) intel.set({ chatId: BigInt(i), title: `c${i}`, app: "" });
		expect(() => intel.set({ chatId: 9999n, title: "one too many", app: "" })).toThrow(/at most/);
		expect(intel.list()).toHaveLength(MAX_INTEL_SOURCES);
	});

	test("a write that fails leaves the list as it was and tells no listener", () => {
		const { dir, intel } = sources();
		intel.set({ chatId: 1n, title: "one", app: "" });
		const heard: number[] = [];
		intel.onChange((items) => heard.push(items.length));
		const file = join(dir, CHAT_INTEL_FILE);
		chmodSync(dir, 0o500);
		try {
			if (process.getuid?.() !== 0) expect(() => intel.set({ chatId: 2n, title: "two", app: "" })).toThrow();
			else return;
		} finally {
			chmodSync(dir, 0o700);
		}
		expect(intel.list().map((i) => i.chatId)).toEqual(["1"]);
		expect(heard).toEqual([]);
		expect(JSON.parse(readFileSync(file, "utf8")).sources).toHaveLength(1);
	});
});

describe("chat intel over the device link", () => {
	function setup() {
		const log: FakeLog = { starts: [], sent: [], closed: 0 };
		const { core, audit } = makeCore([fakeProvider("fake", log)]);
		cleanup.push(() => core.stop());
		return { core, audit };
	}

	test("a device adds, lists and removes sources; a bad request is refused", async () => {
		const { core, audit } = setup();
		const { intel } = sources();
		const link = await pairedDevice({ core, audit, config: new ConfigStore(tempDir("cfg-")), chatIntel: intel });
		const set = await link.request("1", { case: "chatIntelSet", value: { chatId: 5n, title: "CTI VN", app: "telegram" } });
		expect(set.body.case).toBe("chatIntelState");
		expect(set.body.case === "chatIntelState" ? set.body.value.items.map((i) => ({ chatId: i.chatId, title: i.title, app: i.app })) : []).toEqual([{ chatId: 5n, title: "CTI VN", app: "telegram" }]);
		const listed = await link.request("2", { case: "chatIntelList", value: {} });
		expect(listed.body.case === "chatIntelState" ? listed.body.value.items.length : -1).toBe(1);
		const bad = await link.request("3", { case: "chatIntelSet", value: { chatId: 0n, title: "", app: "" } });
		expect(bad.body.case === "error" ? bad.body.value.code : undefined).toBe(ErrorCode.INVALID);
		const removed = await link.request("4", { case: "chatIntelRemove", value: { chatId: 5n } });
		expect(removed.body.case === "chatIntelState" ? removed.body.value.items : null).toEqual([]);
		link.close();
	});

	test("a machine without intel sources says the request is unsupported", async () => {
		const { core, audit } = setup();
		const link = await pairedDevice({ core, audit, config: new ConfigStore(tempDir("cfg-")) });
		const answer = await link.request("1", { case: "chatIntelList", value: {} });
		expect(answer.body.case).toBe("error");
		link.close();
	});
});
