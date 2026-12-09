// The reply card's way to a project's repository: the prompt for its AI shows
// only when the analysis hands one, copies to the clipboard, and what the
// owner pastes back (counted; over 8000 characters it is kept whole and waits
// for the owner to take some out) goes with a new run,
// deep or not, and leaves the box empty; what an analysis was given shows
// folded under its own heading.
import { ChatAnalyzeStatus } from "@achoo254/chat-proto/remote/remote";
import { generateKeyPair, REPLY_ANALYSIS_MAX_CONTEXT, type KeyPair } from "@achoo254/chat-remote-protocol";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { offerContext } from "../../src/messaging/ui/reply-repo-context.tsx";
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
const PROMPT = "Trong repo billing, MR !12 đã lên prod chưa? Trả lời ngắn.";

beforeEach(async () => {
	window.localStorage.clear();
	window.localStorage.setItem("chat:ai-open", "1");
	device = await generateKeyPair();
});

afterEach(() => {
	window.WebSocket = NativeWebSocket;
	vi.restoreAllMocks();
});

/** The chat open with its card once the analysis shows, its first run ended so another may be asked for. */
async function openCard(stored: { repo?: boolean; pasted?: string } = {}) {
	const chat = setup("telegram");
	const work = await workMachine(device);
	if (stored.repo === true) chat.reply.repoPrompt = { project: "billing", why: "Cần biết MR đã lên prod chưa", prompt: PROMPT };
	chat.reply.pastedContext = stored.pasted;
	renderReply(chat.fixture, work.machines, chat.reply, `/c/${chat.chatId}`);
	const card = await screen.findByRole("region", { name: "Trợ lý trả lời" }, LONG);
	await within(card).findByText("Hỏi tiến độ MR", {}, LONG);
	await waitFor(() => expect(work.analyses).toHaveLength(1), LONG);
	work.machine.send(work.machine.socket, { case: "chatAnalyzeState", value: { chatId: BigInt(chat.chatId), state: ChatAnalyzeStatus.DONE, analysisId: 5n } });
	await waitFor(() => expect(within(card).getByRole<HTMLButtonElement>("button", { name: "Phân tích lại" }).disabled).toBe(false), LONG);
	return { ...chat, ...work, card };
}

describe("the repository prompt", () => {
	it("shows only when the analysis hands one; the paste box opens on asking", async () => {
		const { card } = await openCard();
		expect(within(card).queryByRole("region", { name: "Cần hỏi AI của repo" })).toBeNull();
		expect(within(card).queryByRole("textbox", { name: "Dán kết quả từ AI của repo" })).toBeNull();
		expect(within(card).queryByText("Bối cảnh bạn đã dán")).toBeNull();
		await userEvent.click(within(card).getByRole("button", { name: "Thêm bối cảnh" }));
		expect(within(card).getByRole("textbox", { name: "Dán kết quả từ AI của repo" })).toBeTruthy();
	});

	it("shows the project, why and prompt, and copies the prompt", async () => {
		const writeText = vi.fn(async (_text: string) => undefined);
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
		const { card } = await openCard({ repo: true });
		const part = within(card).getByRole("region", { name: "Cần hỏi AI của repo" });
		expect(within(part).getByText("Dự án: billing")).toBeTruthy();
		expect(within(part).getByText("Cần biết MR đã lên prod chưa")).toBeTruthy();
		const box = within(part).getByRole<HTMLTextAreaElement>("textbox", { name: "Prompt cho AI của repo" });
		expect(box.value).toBe(PROMPT);
		expect(box.readOnly).toBe(true);
		await userEvent.click(within(part).getByRole("button", { name: "Chép prompt" }));
		expect(writeText).toHaveBeenCalledWith(PROMPT);
		expect(await within(part).findByText("Đã chép")).toBeTruthy();
		// The paste box shows without asking.
		expect(within(card).getByRole("textbox", { name: "Dán kết quả từ AI của repo" })).toBeTruthy();
	});

	it("asks on the machine: the prompt goes in the panel's box, and an answer handed back fills the paste box", async () => {
		const { card, chatId } = await openCard({ repo: true });
		const part = within(card).getByRole("region", { name: "Cần hỏi AI của repo" });
		await userEvent.click(within(part).getByRole("button", { name: "Hỏi trên máy" }));
		const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Hỏi AI về hội thoại này…" }, LONG);
		expect(box.value).toBe(PROMPT);

		act(() => offerContext(chatId, "MR !12 đã lên prod"));
		act(() => offerContext(chatId, "lúc 15:00"));
		// The card folded away for the conversation; the panel's «Dùng cho thẻ gợi ý» opens it again.
		const paste = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Dán kết quả từ AI của repo", hidden: true }, LONG);
		expect(paste.value).toBe("MR !12 đã lên prod\n\nlúc 15:00");
		// A long answer comes whole, never cut at its end.
		const long = "y".repeat(REPLY_ANALYSIS_MAX_CONTEXT);
		act(() => offerContext(chatId, long));
		await waitFor(() => expect(paste.value).toBe(`MR !12 đã lên prod\n\nlúc 15:00\n\n${long}`), LONG);
		// What is typed lasts for the tab: leave the box empty for the next test.
		fireEvent.change(paste, { target: { value: "" } });
	});

	it("counts what is pasted, keeps a text over the limit whole until some is taken out, then sends it with the chosen depth and empties the box", async () => {
		const { card, analyses } = await openCard({ repo: true });
		const paste = within(card).getByRole<HTMLTextAreaElement>("textbox", { name: "Dán kết quả từ AI của repo" });
		const send = within(card).getByRole<HTMLButtonElement>("button", { name: "Phân tích lại với bối cảnh này" });
		expect(send.disabled).toBe(true);
		expect(within(card).getByText(`0/${REPLY_ANALYSIS_MAX_CONTEXT} ký tự`)).toBeTruthy();

		fireEvent.change(paste, { target: { value: "x".repeat(REPLY_ANALYSIS_MAX_CONTEXT + 500) } });
		// Nothing of its end is cut unseen: the box says it is too long and no run goes.
		expect(paste.value).toHaveLength(REPLY_ANALYSIS_MAX_CONTEXT + 500);
		expect(paste.getAttribute("aria-invalid")).toBe("true");
		expect(within(card).getByText(`${REPLY_ANALYSIS_MAX_CONTEXT + 500}/${REPLY_ANALYSIS_MAX_CONTEXT} ký tự: dài quá giới hạn, xoá bớt phần không cần rồi mới phân tích lại được.`)).toBeTruthy();
		expect(send.disabled).toBe(true);

		fireEvent.change(paste, { target: { value: "  MR !12 lên prod lúc 15:00  " } });
		expect(within(card).getByText(`29/${REPLY_ANALYSIS_MAX_CONTEXT} ký tự`)).toBeTruthy();
		await userEvent.click(within(card).getByRole("checkbox", { name: "Dùng phân tích kỹ" }));
		await userEvent.click(send);
		await waitFor(() => expect(analyses).toHaveLength(2), LONG);
		expect(analyses[1]).toMatchObject({ deep: true, context: "MR !12 lên prod lúc 15:00" });
		expect(paste.value).toBe("");
		// One run at a time: the next waits for this one.
		expect(send.disabled).toBe(true);
	});

	it("sends a plain run when deep is left off", async () => {
		const { card, analyses } = await openCard({ repo: true });
		fireEvent.change(within(card).getByRole("textbox", { name: "Dán kết quả từ AI của repo" }), { target: { value: "đã merge" } });
		await userEvent.click(within(card).getByRole("button", { name: "Phân tích lại với bối cảnh này" }));
		await waitFor(() => expect(analyses).toHaveLength(2), LONG);
		expect(analyses[1]).toMatchObject({ deep: false, context: "đã merge" });
	});

	it("shows what the analysis was given, folded, as plain text", async () => {
		const pasted = "<b>MR !12</b> đã merge";
		const { card } = await openCard({ pasted });
		const summary = within(card).getByText("Bối cảnh bạn đã dán");
		const details = summary.closest("details");
		expect(details?.open).toBe(false);
		expect(within(card).getByText(pasted)).toBeTruthy();
		expect(card.querySelector("b")).toBeNull();
	});
});
