// The chat access setting over the sealed device link: ChatAccessGet and ChatAccessSet, answered with ChatAccessState.
import { ChatAccessAction, ChatAccessScope, ErrorReason } from "@achoo254/chat-proto/remote/remote";
import { afterEach, describe, expect, test } from "vitest";
import { ChatAccessStore, type StoredChatAccess } from "../../src/chat-access/access-store.ts";
import { chatAccessStateBody, chatFromWire, settingsFromWire } from "../../src/chat-access/access-wire.ts";
import { ConfigStore } from "../../src/config.ts";
import { fakeProvider } from "../fake-provider.ts";
import { makeCore, tempDir } from "../harness.ts";
import { pairedDevice } from "../support/device-link.ts";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function device(withAccess = true) {
	const { core, audit } = makeCore([fakeProvider("fake", { starts: [], sent: [], closed: 0 })]);
	cleanup.push(() => core.stop());
	let kept: StoredChatAccess | undefined;
	const store = new ChatAccessStore({ read: () => kept, write: (next) => void (kept = next), projectDirs: () => ["/work/a"] });
	const state = () => chatAccessStateBody({ settings: store.settings(), chats: store.chats(), providerIds: ["claude"], sandboxAvailable: false, platform: "linux" });
	const link = await pairedDevice({ core, audit, config: new ConfigStore(tempDir("cfg-")), ...(withAccess ? { chatAccess: { set: (input: ReturnType<typeof settingsFromWire>) => store.set(input), setChat: (chatId: string, input: ReturnType<typeof chatFromWire>) => store.setChat(chatId, input), state } } : {}) });
	cleanup.push(() => link.close());
	return link;
}

describe("chat access over the device link", () => {
	test("a device reads the setting, changes it and gets the new state; an unknown level is refused", async () => {
		const link = await device();
		const first = await link.request("1", { case: "chatAccessGet", value: {} });
		expect(first.body.case === "chatAccessState" ? first.body.value.settings : undefined).toMatchObject({ scope: ChatAccessScope.FOLDERS, action: ChatAccessAction.ASK, folders: ["/work/a"] });

		const set = await link.request("2", { case: "chatAccessSet", value: { settings: { scope: ChatAccessScope.MACHINE, action: ChatAccessAction.READ_ONLY, folders: [], mcp: [], blockedFolders: [] } } });
		expect(set.body.case === "chatAccessState" ? set.body.value.settings : undefined).toMatchObject({ scope: ChatAccessScope.MACHINE, action: ChatAccessAction.READ_ONLY });

		const bad = await link.request("3", { case: "chatAccessSet", value: { settings: { scope: ChatAccessScope.UNSPECIFIED, action: ChatAccessAction.FREE, folders: [], mcp: [], blockedFolders: [] } } });
		expect(bad.body.case).toBe("error");
		const again = await link.request("4", { case: "chatAccessGet", value: {} });
		expect(again.body.case === "chatAccessState" ? again.body.value.settings?.scope : undefined).toBe(ChatAccessScope.MACHINE);
	});

	test("a device narrows one chat without touching the machine's setting, and a chat that narrows nothing goes back", async () => {
		const link = await device();
		const chat = { chatId: 42n, scope: ChatAccessScope.CHAT_ONLY, action: ChatAccessAction.UNSPECIFIED, narrowFolders: false, folders: [], narrowMcp: true, mcp: [] };
		const set = await link.request("1", { case: "chatAccessSet", value: { chat } });
		const state = set.body.case === "chatAccessState" ? set.body.value : undefined;
		expect(state?.settings).toMatchObject({ scope: ChatAccessScope.FOLDERS, action: ChatAccessAction.ASK, folders: ["/work/a"] });
		expect(state?.chats).toEqual([expect.objectContaining({ chatId: 42n, scope: ChatAccessScope.CHAT_ONLY, action: ChatAccessAction.UNSPECIFIED, narrowFolders: false, narrowMcp: true, mcp: [] })]);

		const back = await link.request("2", { case: "chatAccessSet", value: { chat: { ...chat, scope: ChatAccessScope.UNSPECIFIED, narrowMcp: false } } });
		expect(back.body.case === "chatAccessState" ? back.body.value.chats : undefined).toEqual([]);

		const bad = await link.request("3", { case: "chatAccessSet", value: { chat: { ...chat, chatId: 0n } } });
		expect(bad.body.case).toBe("error");
	});

	test("a machine without the setting says the request is unsupported", async () => {
		const link = await device(false);
		const res = await link.request("1", { case: "chatAccessGet", value: {} });
		expect(res.body.case === "error" ? res.body.value.reason : undefined).toBe(ErrorReason.UNSUPPORTED_REQUEST);
	});
});
