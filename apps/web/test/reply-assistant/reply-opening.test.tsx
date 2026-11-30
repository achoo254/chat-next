// Opening a Telegram chat with the AI box closed: the machine's run is
// followed to its end whatever the chat shows meanwhile (also once the user
// left it), so the next question is asked again; and what an earlier opening
// read never spends a run, only what this one read does.
import { EventKeys } from "@achoo254/chat-core";
import { ChatType } from "@achoo254/chat-proto/chats";
import { ChatAnalyzeStatus } from "@achoo254/chat-proto/remote/remote";
import { generateKeyPair, type KeyPair } from "@achoo254/chat-remote-protocol";
import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navigate, paths } from "../../src/router.tsx";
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
	device = await generateKeyPair();
});

afterEach(() => {
	window.WebSocket = NativeWebSocket;
	vi.restoreAllMocks();
});

/** The chat open with no AI box, beside another chat to leave to. */
async function openChat() {
	const chat = setup("telegram");
	const other = chat.fixture.createChat(ChatType.GROUP, "Nhóm khác", [chat.fixture.selfId]);
	const work = await workMachine(device);
	const app = renderReply(chat.fixture, work.machines, chat.reply, `/c/${chat.chatId}`);
	await screen.findByRole("log", { name: "Tin nhắn" }, LONG);
	/** Leaves the chat. */
	const leave = () => act(async () => navigate(paths.chat(other)));
	/** Opens it again, more than 30 seconds after the machine was asked. */
	const reopen = async () => {
		const later = Date.now() + 31_000;
		vi.spyOn(Date, "now").mockReturnValue(later);
		await act(async () => navigate(paths.chat(chat.chatId)));
	};
	const done = () =>
		act(async () => work.machine.send(work.machine.socket, { case: "chatAnalyzeState", value: { chatId: BigInt(chat.chatId), state: ChatAnalyzeStatus.DONE, analysisId: 6n } }));
	return { ...chat, ...work, ...app, leave, reopen, done };
}

/** Lets a request that should not happen go out. */
async function settle(): Promise<void> {
	await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
}

describe("opening a chat with the AI box closed", () => {
	it("hears the machine is done after the result was announced, and asks for the next question", async () => {
		const { chatId, reply, analyses, events, leave, reopen, done } = await openChat();
		expect(screen.queryByRole("region", { name: "Trợ lý trả lời" })).toBeNull();
		await waitFor(() => expect(analyses).toHaveLength(1), LONG);

		const reads = reply.asked.length;
		reply.pending = false;
		events().emit(EventKeys.chatAnalysis(chatId));
		await waitFor(() => expect(reply.asked.length).toBeGreaterThan(reads), LONG);
		await settle();
		await done();

		await leave();
		reply.pending = true;
		await reopen();
		await waitFor(() => expect(analyses).toHaveLength(2), LONG);
	});

	it("follows the run after the user left the chat", async () => {
		const { reply, analyses, leave, reopen, done } = await openChat();
		await waitFor(() => expect(analyses).toHaveLength(1), LONG);
		await leave();
		await settle();
		reply.pending = false;
		await done();
		reply.pending = true;
		await reopen();
		await waitFor(() => expect(analyses).toHaveLength(2), LONG);
	});

	it("asks again once the connection was lost during the run", async () => {
		const { machine, analyses, leave, reopen } = await openChat();
		await waitFor(() => expect(analyses).toHaveLength(1), LONG);
		await leave();
		await act(async () => machine.socket.drop());
		await reopen();
		await waitFor(() => expect(analyses).toHaveLength(2), LONG);
	});

	it("spends no run on what an earlier opening read: not when the read fails, nor when another device analysed the chat", async () => {
		const { reply, analyses, leave, reopen, done } = await openChat();
		await waitFor(() => expect(analyses).toHaveLength(1), LONG);
		// Still waiting as this device last read it.
		await done();
		await settle();
		await leave();

		const opensWithoutAsking = async () => {
			const reads = reply.asked.length;
			await reopen();
			await waitFor(() => expect(reply.asked.length).toBeGreaterThan(reads), LONG);
			await settle();
			expect(analyses).toHaveLength(1);
			await leave();
		};
		reply.down = true;
		await opensWithoutAsking();
		reply.down = false;
		reply.pending = false;
		await opensWithoutAsking();

		reply.pending = true;
		await reopen();
		await waitFor(() => expect(analyses).toHaveLength(2), LONG);
	});
});
