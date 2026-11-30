// The reply assistant's bar and its suggestions in the AI panel: they open by
// themselves only for a message the user neither answered nor asked the AI
// about, take the place of the AI's conversation (never a part of its
// scroll), fold when a question is sent, and a new analysis only marks the
// bar. The button pressed says its run goes on, then what became of it.
import { EventKeys } from "@achoo254/chat-core";
import { ChatAnalyzeStatus, Role, ThreadState, type ThreadSend, type ThreadSummary } from "@achoo254/chat-proto/remote/remote";
import { generateKeyPair, type KeyPair } from "@achoo254/chat-remote-protocol";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WindowItem } from "../../src/messaging/data/store.ts";
import { askedSeq, ownNewestSeq, rememberAsked } from "../../src/messaging/ui/use-reply-panel.ts";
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
const ANSWER = "Đây là câu trả lời của AI";

beforeEach(async () => {
	window.localStorage.clear();
	window.localStorage.setItem("chat:ai-open", "1");
	device = await generateKeyPair();
});

afterEach(() => {
	window.WebSocket = NativeWebSocket;
});

/** The chat open with its AI panel; `session`: the machine already has the chat's AI session. */
async function openPanel({ session = false, before }: { session?: boolean; before?: (chat: ReturnType<typeof setup>) => void } = {}) {
	const chat = setup("telegram");
	before?.(chat);
	const work = await workMachine(device);
	const sends: ThreadSend[] = [];
	if (session) {
		const thread = { id: "chat-1", title: "Nam", dir: "/chats/1", provider: "claude", state: ThreadState.IDLE, chatId: BigInt(chat.chatId) } as ThreadSummary;
		const base = work.machine.handler;
		work.machine.handler = (frame, socket) => {
			const b = frame.body;
			if (b.case === "threadList") return [{ case: "threadListResult", value: { threads: [thread], openSessions: 0, maxSessions: 3 } }];
			if (b.case === "threadSubscribe") {
				return [{ case: "threadItems", value: { threadId: thread.id, items: [{ id: "a1", seq: 1n, revision: 1, at: 1n, body: { case: "text", value: { role: Role.ASSISTANT, text: ANSWER, clientMsgId: "" } } }], cursor: { epoch: 1n, seq: 1n } } }];
			}
			if (b.case === "threadSend") {
				sends.push(b.value);
				return [{ case: "ack", value: {} }];
			}
			return base(frame, socket);
		};
	}
	const app = renderReply(chat.fixture, work.machines, chat.reply, `/c/${chat.chatId}`);
	const panel = await screen.findByRole("complementary", { name: /^AI/ }, LONG);
	const bar = await within(panel).findByRole("button", { name: /^Trợ lý trả lời/ }, LONG);
	const say = (state: ChatAnalyzeStatus, analysisId = 0n) => work.machine.send(work.machine.socket, { case: "chatAnalyzeState", value: { chatId: BigInt(chat.chatId), state, analysisId } });
	return { ...chat, ...work, ...app, panel, bar, sends, say };
}

/** Folded, with the stored analysis read (the bar says what it is about). */
async function staysFolded(bar: HTMLElement): Promise<void> {
	await waitFor(() => expect(bar.textContent).toMatch(/Hỏi tiến độ MR|đang phân tích/), LONG);
	await new Promise((resolve) => setTimeout(resolve, 300));
	expect(bar.getAttribute("aria-expanded")).toBe("false");
	expect(screen.queryByRole("region", { name: "Trợ lý trả lời" })).toBeNull();
}

describe("the suggestions", () => {
	it("open by themselves for a message that waits, outside the AI's conversation, and fold and open from the bar", async () => {
		const { panel, bar } = await openPanel({ session: true });
		await within(panel).findByText(ANSWER, {}, LONG);
		const card = await within(panel).findByRole("region", { name: "Trợ lý trả lời" }, LONG);
		expect(bar.getAttribute("aria-expanded")).toBe("true");
		// In place of the conversation: never in its scroll, which cannot be reached under them.
		const messages = panel.querySelector(".mx-messages");
		expect(card.isConnected).toBe(true);
		expect(messages).toBeTruthy();
		expect(messages?.contains(card)).toBe(false);
		expect(messages?.hasAttribute("inert")).toBe(true);

		await userEvent.click(bar);
		expect(bar.getAttribute("aria-expanded")).toBe("false");
		expect(within(panel).queryByRole("region", { name: "Trợ lý trả lời" })).toBeNull();
		expect(messages?.hasAttribute("inert")).toBe(false);
		await userEvent.click(bar);
		expect(await within(panel).findByRole("region", { name: "Trợ lý trả lời" })).toBe(card);
	});

	it("open also once the message was analysed, while it is not answered", async () => {
		const { panel } = await openPanel({ before: ({ reply }) => void (reply.pending = false) });
		expect(await within(panel).findByRole("region", { name: "Trợ lý trả lời" }, LONG)).toBeTruthy();
	});

	it("stay folded once the user answered in the chat", async () => {
		const { bar } = await openPanel({
			before: ({ fixture, chatId, reply }) => {
				reply.pending = false;
				fixture.send(fixture.selfId, chatId, "Xong rồi anh");
			},
		});
		await staysFolded(bar);
	});

	it("stay folded when the user asked the AI about the chat since the message came", async () => {
		const { bar } = await openPanel({ before: ({ fixture, chatId }) => rememberAsked(fixture.selfId, chatId, 1) });
		await staysFolded(bar);
	});

	it("fold when a question is sent, which is remembered for the message", async () => {
		const { fixture, chatId, panel, bar, sends } = await openPanel({ session: true });
		await within(panel).findByRole("region", { name: "Trợ lý trả lời" }, LONG);
		await within(panel).findByText(ANSWER, {}, LONG);
		const messages = panel.querySelector(".mx-messages") as HTMLElement;
		Object.defineProperty(messages, "scrollHeight", { value: 900, configurable: true });
		messages.scrollTop = 0;
		const box = within(panel).getByRole("textbox");
		await userEvent.type(box, "Tóm tắt giúp tôi{Enter}");
		await waitFor(() => expect(sends).toHaveLength(1), LONG);
		expect(bar.getAttribute("aria-expanded")).toBe("false");
		// The end of the conversation, where the question and its answer come.
		expect(messages.scrollTop).toBe(900);
		await waitFor(() => expect(askedSeq(fixture.selfId, chatId)).toBe(1), LONG);
	});

	it("only mark the bar for an analysis that comes while folded, until they are opened", async () => {
		const { chatId, reply, panel, bar, events } = await openPanel();
		await within(panel).findByRole("region", { name: "Trợ lý trả lời" }, LONG);
		await userEvent.click(bar);
		expect(within(bar).queryByText("Mới")).toBeNull();
		reply.analysisId = 6n;
		events().emit(EventKeys.chatAnalysis(chatId));
		expect(await within(bar).findByText("Mới", {}, LONG)).toBeTruthy();
		expect(bar.getAttribute("aria-expanded")).toBe("false");
		await userEvent.click(bar);
		expect(within(bar).queryByText("Mới")).toBeNull();
	});

	it("leave the memory choice of the first question in sight", async () => {
		const { panel } = await openPanel();
		await within(panel).findByRole("region", { name: "Trợ lý trả lời" }, LONG);
		expect(await within(panel).findByRole("checkbox", { name: "Ghi nhớ trong phiên này" }, LONG)).toBeTruthy();
	});
});

describe("ownNewestSeq", () => {
	const message = (seq: number, fromId: number, topicId: number) => ({ kind: "message", message: { seq, fromId, topicId } }) as WindowItem;
	it("counts the user's messages in the waiting message's topic only", () => {
		const items = [message(1, 2, 7), message(2, 1, 8)];
		expect(ownNewestSeq(items, 1, 1)).toBe(0);
		expect(ownNewestSeq([...items, message(3, 1, 7)], 1, 1)).toBe(3);
	});

	it("counts every topic while the waiting message is not loaded", () => {
		expect(ownNewestSeq([message(12, 1, 8)], 1, 5)).toBe(12);
		expect(ownNewestSeq([], 1, 5)).toBe(0);
	});
});

describe("the buttons", () => {
	it("say the run goes on where they were pressed and on the bar, then that the result was updated", async () => {
		const { reply, panel, bar, analyses, say } = await openPanel();
		const card = await within(panel).findByRole("region", { name: "Trợ lý trả lời" }, LONG);
		await waitFor(() => expect(analyses).toHaveLength(1), LONG);
		say(ChatAnalyzeStatus.DONE, 5n);
		expect(await within(card).findByText(/^Đã cập nhật lúc .* · Sonnet$/, {}, LONG)).toBeTruthy();

		const deep = within(card).getByRole<HTMLButtonElement>("button", { name: "Phân tích kỹ" });
		await userEvent.click(deep);
		expect(deep.getAttribute("aria-busy")).toBe("true");
		expect(deep.textContent).toMatch(/^Đang phân tích…\d+ giây$/);
		expect(within(card).getByRole<HTMLButtonElement>("button", { name: "Phân tích lại" }).disabled).toBe(true);
		expect(within(card).getByText("Bên dưới là kết quả cũ, sẽ được thay khi phân tích xong.")).toBeTruthy();
		expect(within(bar).getByText("PC đang phân tích kỹ")).toBeTruthy();

		// The same words again: the line still says it was updated.
		reply.analysisId = 6n;
		say(ChatAnalyzeStatus.DONE, 6n);
		expect(await within(card).findByText(/^Đã cập nhật lúc /, {}, LONG)).toBeTruthy();
		expect(deep.textContent).toBe("Phân tích kỹ");
		expect(deep.getAttribute("aria-busy")).toBe("false");

		await userEvent.click(within(card).getByRole("button", { name: "Phân tích lại" }));
		await waitFor(() => expect(analyses).toHaveLength(3), LONG);
		say(ChatAnalyzeStatus.DONE, 0n);
		expect(await within(card).findByText("Kết quả vừa chạy không được lưu vì đã có bản mới hơn.", {}, LONG)).toBeTruthy();
	});

	it("are off with the reason beside them when no run is left, «Phân tích kỹ» alone when none on the strong model is", async () => {
		const none = await openPanel({ before: ({ reply }) => Object.assign(reply, { pending: false, runsLeft: 0, opusRunsLeft: 0 }) });
		const card = await within(none.panel).findByRole("region", { name: "Trợ lý trả lời" }, LONG);
		expect(await within(card).findByText(/^Đã hết lượt phân tích hôm nay/, {}, LONG)).toBeTruthy();
		expect(within(card).getByRole<HTMLButtonElement>("button", { name: "Phân tích lại" }).disabled).toBe(true);

		none.reply.runsLeft = 3;
		none.events().emit(EventKeys.chatAnalysis(none.chatId));
		expect(await within(card).findByText(/Đã hết lượt phân tích kỹ hôm nay/, {}, LONG)).toBeTruthy();
		await waitFor(() => expect(within(card).getByRole<HTMLButtonElement>("button", { name: "Phân tích lại" }).disabled).toBe(false), LONG);
		expect(within(card).getByRole<HTMLButtonElement>("button", { name: "Phân tích kỹ" }).disabled).toBe(true);
	});
});
