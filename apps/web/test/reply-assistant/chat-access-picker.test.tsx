// A chat's info › «Trợ lý AI» › its own access on the machine: the menus start at «Theo máy (…)» and offer only what
// is narrower than the machine; a choice goes to the machine over the sealed link for that chat alone, the machine's
// answer shows in the panel's label, and «Về mặc định» drops the chat's own access. A tunelo that keeps no
// access per chat gets a note instead of menus.
import { create } from "@bufbuild/protobuf";
import {
	ChatAccessAction,
	ChatAccessChatSchema,
	ChatAccessScope,
	ChatAccessSettingsSchema,
	type ChatAccessChat,
	type ChatAccessSet,
	LoginState,
} from "@achoo254/chat-proto/remote/remote";
import { generateKeyPair, type KeyPair } from "@achoo254/chat-remote-protocol";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Body } from "../machines/fake-machine.ts";
import { LONG, renderReply, setup, workMachine } from "./reply-fixture.tsx";

let device: KeyPair;

vi.mock("../../src/machines/link/device-keys.ts", () => ({
	deviceKeyStore: () => ({
		device: async () => device,
		renew: async () => device,
		seenMachineKey: async () => null,
		rememberMachineKey: async () => undefined,
		forgetMachineKey: async () => undefined,
	}),
}));

const NativeWebSocket = window.WebSocket;

beforeEach(async () => {
	window.localStorage.clear();
	window.localStorage.setItem("chat:ai-open", "1");
	// The part shows only where a browser can keep the device's key; the key store itself is the mock above.
	vi.stubGlobal("indexedDB", {});
	device = await generateKeyPair();
});

afterEach(() => {
	window.WebSocket = NativeWebSocket;
	vi.unstubAllGlobals();
});

const [KEPT, DROPPED] = ["/Users/me/work/a", "/Users/me/work/b"];
const FOLDERS = [KEPT, DROPPED];

/** The access label of the AI panel, opened again where the chat's info took its place. */
async function panelLabel(text: RegExp): Promise<HTMLElement> {
	const toggle = await screen.findByRole("button", { name: "Hỏi AI" }, LONG);
	if (toggle.getAttribute("aria-pressed") !== "true") await userEvent.click(toggle);
	const panel = await screen.findByRole("complementary", { name: /^AI/ }, LONG);
	return within(panel).findByText(text, { selector: ".ai-access" }, LONG);
}

/** The chat's AI settings, opened from its AI panel (they take the panel's place). */
async function openForm(): Promise<HTMLElement> {
	const panel = await screen.findByRole("complementary", { name: /^AI/ }, LONG);
	await userEvent.click(within(panel).getByRole("button", { name: "Cài đặt AI của chat này" }));
	return screen.findByRole("group", { name: "Trợ lý AI" }, LONG);
}

/** The chat open with its AI panel, on a machine that gives every chat its folders and asks first. */
async function openChat(agentVersion = "3.89.0") {
	const chat = setup("telegram");
	const work = await workMachine(device);
	const sets: ChatAccessSet[] = [];
	let chats: ChatAccessChat[] = [];
	const state = (): Body => ({
		case: "chatAccessState",
		value: {
			settings: create(ChatAccessSettingsSchema, { scope: ChatAccessScope.FOLDERS, action: ChatAccessAction.ASK, folders: FOLDERS, mcp: ["github"] }),
			providers: [{ provider: "claude", scopes: [ChatAccessScope.CHAT_ONLY, ChatAccessScope.FOLDERS, ChatAccessScope.MACHINE], actions: [ChatAccessAction.READ_ONLY, ChatAccessAction.ASK, ChatAccessAction.FREE] }],
			sandboxAvailable: false,
			platform: "win32",
			chats,
		},
	});
	const base = work.machine.handler;
	work.machine.handler = (frame, socket) => {
		const b = frame.body;
		if (b.case === "machineInfoRequest") return [{ case: "machineInfo", value: { name: "PC", os: "win32", agentVersion, maxSessions: 3, providers: [{ id: "claude", name: "Claude Code", loginState: LoginState.OK }] } }];
		if (b.case === "threadList") return [{ case: "threadListResult", value: { threads: [], openSessions: 0, maxSessions: 3 } }];
		if (b.case === "chatAccessGet") return [state()];
		if (b.case === "chatAccessSet") {
			sets.push(b.value);
			const own = b.value.chat;
			if (own !== undefined) {
				const others = chats.filter((c) => c.chatId !== own.chatId);
				const empty = own.scope === ChatAccessScope.UNSPECIFIED && own.action === ChatAccessAction.UNSPECIFIED && !own.narrowFolders && !own.narrowMcp;
				chats = empty ? others : [...others, create(ChatAccessChatSchema, own)];
			}
			return [state()];
		}
		return base(frame, socket);
	};
	renderReply(chat.fixture, work.machines, chat.reply, `/c/${chat.chatId}`);
	return { ...chat, sets };
}

describe("a chat's own access on the machine", () => {
	it("narrows the machine for this chat alone, shows in the panel's label, and goes back to the machine's", async () => {
		const { chatId, sets } = await openChat();
		expect(await panelLabel(/^Quyền của trợ lý: Thư mục đã chọn · Hỏi trước$/)).toBeTruthy();
		const own = await within(await openForm()).findByRole("group", { name: "Quyền của trợ lý trên máy PC" }, LONG);
		const scope = within(own).getByRole<HTMLSelectElement>("combobox", { name: "Trợ lý thấy gì của máy" });
		const action = within(own).getByRole<HTMLSelectElement>("combobox", { name: "Trợ lý được làm gì" });
		// Each menu starts at the machine's level and offers only narrower ones.
		expect([...scope.options].map((o) => o.textContent)).toEqual(["Theo máy (Thư mục đã chọn)", "Chỉ chat"]);
		expect([...action.options].map((o) => o.textContent)).toEqual(["Theo máy (Hỏi trước)", "Chỉ đọc"]);
		expect(within(own).queryByRole("button", { name: "Về mặc định" })).toBeNull();

		await userEvent.selectOptions(action, "read-only");
		await waitFor(() => expect(sets).toHaveLength(1), LONG);
		// Only this chat changes; the machine's own setting is not sent.
		expect(sets[0]?.settings).toBeUndefined();
		expect(sets[0]?.chat).toMatchObject({ chatId: BigInt(chatId), scope: ChatAccessScope.UNSPECIFIED, action: ChatAccessAction.READ_ONLY, narrowFolders: false, narrowMcp: false });
		await waitFor(() => expect(action.value).toBe("read-only"), LONG);

		// Using some of the machine's folders: every folder starts kept, one is taken away.
		await userEvent.click(within(own).getByRole("checkbox", { name: "Chỉ dùng một số thư mục của máy" }));
		await waitFor(() => expect(sets).toHaveLength(2), LONG);
		expect(sets[1]?.chat).toMatchObject({ action: ChatAccessAction.READ_ONLY, narrowFolders: true, folders: FOLDERS });
		await userEvent.click(await within(own).findByRole("checkbox", { name: DROPPED }, LONG));
		await waitFor(() => expect(sets).toHaveLength(3), LONG);
		expect(sets[2]?.chat).toMatchObject({ narrowFolders: true, folders: [KEPT] });
		expect(await panelLabel(/^Quyền của trợ lý: Thư mục đã chọn · Chỉ đọc · quyền riêng của chat$/)).toBeTruthy();

		const again = await within(await openForm()).findByRole("group", { name: "Quyền của trợ lý trên máy PC" }, LONG);
		await userEvent.click(await within(again).findByRole("button", { name: "Về mặc định" }, LONG));
		await waitFor(() => expect(sets).toHaveLength(4), LONG);
		expect(sets[3]?.chat).toMatchObject({ chatId: BigInt(chatId), scope: ChatAccessScope.UNSPECIFIED, action: ChatAccessAction.UNSPECIFIED, narrowFolders: false, narrowMcp: false });
		await waitFor(() => expect(within(again).getByRole<HTMLSelectElement>("combobox", { name: "Trợ lý được làm gì" }).value).toBe(""), LONG);
		expect(await panelLabel(/^Quyền của trợ lý: Thư mục đã chọn · Hỏi trước$/)).toBeTruthy();
	});

	it("a tunelo that keeps no access per chat gets a note, never menus", async () => {
		await openChat("3.88.0");
		const form = await openForm();
		expect(await within(form).findByText("Tunelo trên máy này chưa có quyền riêng cho từng chat. Cập nhật tunelo để dùng.", {}, LONG)).toBeTruthy();
		expect(within(form).queryByRole("group", { name: /Quyền của trợ lý trên máy/ })).toBeNull();
	});
});
