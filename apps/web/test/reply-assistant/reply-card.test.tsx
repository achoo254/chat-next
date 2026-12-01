// The reply assistant in a Telegram chat's AI box: opening the chat asks the
// user's machine for one analysis when something waits
// (never for a Zalo chat), who asks shows from the profile, a draft goes into
// the composer replying to the message it answers, and sending it after an
// edit, or as a file's caption, records the outcome with how much changed;
// a message that only followed a cleared draft records nothing. A newer
// analysis that read as far shows in place of the old one.
import { create } from "@bufbuild/protobuf";
import { EventKeys } from "@achoo254/chat-core";
import { ContactApp, ContactProfileSchema, ContactRole, DraftOutcome, type ContactProfile } from "@achoo254/chat-proto/reply_assistant";
import { ChatAnalyzeStatus } from "@achoo254/chat-proto/remote/remote";
import { generateKeyPair, type KeyPair } from "@achoo254/chat-remote-protocol";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boxValue } from "../support/plain-text-box.ts";
import { DRAFT, LONG, OTHER_DRAFT, renderReply, setup, workMachine } from "./reply-fixture.tsx";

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
	// The AI box stays open from an earlier visit.
	window.localStorage.setItem("chat:ai-open", "1");
	device = await generateKeyPair();
});

afterEach(() => {
	window.WebSocket = NativeWebSocket;
});

/** The chat open with its card, once the analysis shows. */
async function openCard() {
	const chat = setup("telegram");
	const work = await workMachine(device);
	chat.fixture.enableMedia();
	const app = renderReply(chat.fixture, work.machines, chat.reply, `/c/${chat.chatId}`);
	const card = await screen.findByRole("region", { name: "Trợ lý trả lời" }, LONG);
	await within(card).findByText("Hỏi tiến độ MR", {}, LONG);
	const box = await screen.findByRole("textbox", { name: /Tin nhắn tới/ }, LONG);
	return { ...chat, ...work, ...app, card, box };
}

/** Puts draft `n` of the card, whose text is `text`, in the composer. */
async function takeDraft(card: HTMLElement, box: HTMLElement, n: number, text: string): Promise<void> {
	await userEvent.click(within(within(card).getByRole("group", { name: `Nháp ${n}` })).getByRole("button", { name: "Đưa vào ô soạn tin" }));
	await waitFor(() => expect(boxValue(box)).toBe(text));
}

describe("the reply assistant", () => {
	it("asks once on opening, shows who asks from the profile, and records a draft sent after an edit", async () => {
		const { fixture, chatId, reply } = setup("telegram");
		const { machine, machines, analyses } = await workMachine(device);
		const { outcomes } = reply;
		renderReply(fixture, machines, reply, `/c/${chatId}`);

		const card = await screen.findByRole("region", { name: "Trợ lý trả lời" }, LONG);
		expect(await within(card).findByText("Anh Nam", {}, LONG)).toBeTruthy();
		expect(within(card).getByText("Hỏi tiến độ MR")).toBeTruthy();
		await waitFor(() => expect(analyses).toHaveLength(1), LONG);
		expect(analyses[0]).toMatchObject({ chatId: BigInt(chatId), deep: false });
		expect(await within(card).findByText("PC đang phân tích (sonnet)…", {}, LONG)).toBeTruthy();

		expect(within(card).getByText("Chưa tra được: KPI")).toBeTruthy();
		expect(within(card).getByText("(gitlab · MR !12)")).toBeTruthy();
		const draft = within(card).getByRole("group", { name: "Nháp 1" });
		await userEvent.click(within(draft).getByRole("button", { name: "Đưa vào ô soạn tin" }));
		const box = await screen.findByRole("textbox", { name: /Tin nhắn tới/ }, LONG);
		await waitFor(() => expect(boxValue(box)).toBe(DRAFT));
		// It replies to the message the analysis answers.
		expect(await screen.findByRole("button", { name: "Huỷ trả lời (Esc)" }, LONG)).toBeTruthy();
		await userEvent.type(box, " nhé{Enter}");

		await waitFor(() => expect(outcomes).toHaveLength(1), LONG);
		expect(outcomes[0]).toMatchObject({ analysisId: 5n, draftIndex: 0, outcome: DraftOutcome.EDITED, draftText: DRAFT });
		expect(outcomes[0]?.sentSeq).toBeGreaterThan(1n);
		expect(outcomes[0]?.editRatio).toBeCloseTo(4 / [...DRAFT].length, 5);

		// The run ends: «Phân tích kỹ» asks again, for the strong model.
		const deep = within(card).getByRole<HTMLButtonElement>("button", { name: "Phân tích kỹ" });
		expect(deep.disabled).toBe(true);
		machine.send(machine.socket, { case: "chatAnalyzeState", value: { chatId: BigInt(chatId), state: ChatAnalyzeStatus.DONE, analysisId: 5n } });
		await waitFor(() => expect(deep.disabled).toBe(false), LONG);
		await userEvent.click(deep);
		await waitFor(() => expect(analyses.at(-1)).toMatchObject({ deep: true }), LONG);
	});

	it("marks the draft in the message box, and the one sent, on every device", async () => {
		const { card, box, reply, chatId, events } = await openCard();
		const state = (n: number) => within(card).getByRole("group", { name: `Nháp ${n}` }).querySelector(".ra-draft-state")?.textContent ?? "";
		expect([state(1), state(2)]).toEqual(["", ""]);
		await takeDraft(card, box, 1, DRAFT);
		await waitFor(() => expect(state(1)).toBe("Đang trong ô soạn tin"));
		// Emptied: it waits there no more.
		await userEvent.clear(box);
		await waitFor(() => expect(state(1)).toBe(""));
		await takeDraft(card, box, 2, OTHER_DRAFT);
		await waitFor(() => expect([state(1), state(2)]).toEqual(["", "Đang trong ô soạn tin"]));
		// Sent from another device: the server says so.
		reply.sentDrafts.set(0, DraftOutcome.EDITED);
		events().emit(EventKeys.chatAnalysis(chatId));
		await waitFor(() => expect(state(1)).toBe("Đã gửi, có sửa"), LONG);
	});

	it("never asks for a Zalo chat", async () => {
		const { fixture, chatId, reply } = setup("zalo");
		const { machines, analyses } = await workMachine(device);
		renderReply(fixture, machines, reply, `/c/${chatId}`);

		await screen.findByRole("log", { name: "Tin nhắn" }, LONG);
		await screen.findByRole("complementary", { name: /^AI/ }, LONG);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(screen.queryByRole("region", { name: "Trợ lý trả lời" })).toBeNull();
		expect(reply.asked).toEqual([]);
		expect(analyses).toEqual([]);
	});

	it("records nothing for another message sent after the draft was cleared", async () => {
		const { fixture, chatId, reply, card, box } = await openCard();
		await takeDraft(card, box, 1, DRAFT);
		await userEvent.clear(box);
		await userEvent.type(box, "Mai họp lúc mấy giờ anh?{Enter}");
		await waitFor(() => expect(fixture.server.expectedMessages(chatId, fixture.selfId)).toHaveLength(2), LONG);

		// The next draft sent is recorded alone, with its own message.
		await takeDraft(card, box, 2, OTHER_DRAFT);
		await userEvent.type(box, "{Enter}");
		await waitFor(() => expect(reply.outcomes).toHaveLength(1), LONG);
		expect(reply.outcomes[0]).toMatchObject({ draftIndex: 1, outcome: DraftOutcome.SENT, sentSeq: 3n });
	});

	it("records a draft sent as a file's caption with the file's message", async () => {
		const { reply, card, box } = await openCard();
		await takeDraft(card, box, 1, DRAFT);
		fireEvent.change(await screen.findByTestId("pick-files", {}, LONG), { target: { files: [new File([new Uint8Array(2000)], "bao-cao.pdf", { type: "application/pdf" })] } });
		await screen.findByRole("group", { name: "File sắp gửi" }, LONG);
		await userEvent.type(box, " nhé{Enter}");
		await waitFor(() => expect(reply.outcomes).toHaveLength(1), LONG);
		expect(reply.outcomes[0]).toMatchObject({ analysisId: 5n, draftIndex: 0, outcome: DraftOutcome.EDITED, draftText: DRAFT, sentSeq: 2n });
	});

	it("shows a newer analysis that read as far, drops the old one's draft and records the new one's", async () => {
		const { chatId, reply, machine, analyses, card, box, events } = await openCard();
		await waitFor(() => expect(analyses).toHaveLength(1), LONG);
		await takeDraft(card, box, 1, DRAFT);
		const newDraft = "Tối nay bên em đưa lên nhé";
		reply.analysisId = 6n;
		reply.need = "Hỏi ngày lên prod";
		reply.draft = newDraft;
		events().emit(EventKeys.chatAnalysis(chatId));
		expect(await within(card).findByText("Hỏi ngày lên prod", {}, LONG)).toBeTruthy();
		await waitFor(() => expect(reply.outcomes).toHaveLength(1), LONG);
		expect(reply.outcomes[0]).toMatchObject({ analysisId: 5n, draftIndex: 0, outcome: DraftOutcome.DISCARDED });

		await userEvent.clear(box);
		await takeDraft(card, box, 1, newDraft);
		await userEvent.type(box, "{Enter}");
		await waitFor(() => expect(reply.outcomes).toHaveLength(2), LONG);
		expect(reply.outcomes[1]).toMatchObject({ analysisId: 6n, draftIndex: 0, outcome: DraftOutcome.SENT });

		// A run whose result was superseded (no id) ends all the same, and what is stored is read.
		const deep = within(card).getByRole<HTMLButtonElement>("button", { name: "Phân tích kỹ" });
		expect(deep.disabled).toBe(true);
		reply.need = "Hỏi bản mới nhất";
		machine.send(machine.socket, { case: "chatAnalyzeState", value: { chatId: BigInt(chatId), state: ChatAnalyzeStatus.DONE, analysisId: 0n } });
		expect(await within(card).findByText("Hỏi bản mới nhất", {}, LONG)).toBeTruthy();
		expect(deep.disabled).toBe(false);
	});

	it("stops offering to add the asker once they are in the contacts", async () => {
		const { fixture, chatId, reply } = setup("telegram");
		const { machines } = await workMachine(device);
		reply.inContacts = false;
		const { events } = renderReply(fixture, machines, reply, `/c/${chatId}`);
		const card = await screen.findByRole("region", { name: "Trợ lý trả lời" }, LONG);
		expect(await within(card).findByRole("button", { name: "Thêm vào danh bạ" }, LONG)).toBeTruthy();
		reply.inContacts = true;
		events().emit(EventKeys.contactProfiles);
		expect(await within(card).findByText("Anh Nam", {}, LONG)).toBeTruthy();
		expect(within(card).queryByRole("button", { name: "Thêm vào danh bạ" })).toBeNull();
	});

	it("opens the profile form only with the stored profile in it, so saving keeps what it holds", async () => {
		const { fixture, nam, chatId, reply } = setup("telegram");
		const { machines } = await workMachine(device);
		reply.inContacts = false;
		let answer: (profiles: ContactProfile[]) => void = () => undefined;
		reply.listed = new Promise((resolve) => {
			answer = resolve;
		});
		renderReply(fixture, machines, reply, `/c/${chatId}`);
		const card = await screen.findByRole("region", { name: "Trợ lý trả lời" }, LONG);
		await userEvent.click(await within(card).findByRole("button", { name: "Thêm vào danh bạ" }, LONG));
		const waiting = await screen.findByRole("dialog", { name: "Thêm vào danh bạ" }, LONG);
		expect(within(waiting).getByRole("status").textContent).toBe("Đang tải…");
		expect(within(waiting).queryByRole("button", { name: "Lưu" })).toBeNull();

		answer([create(ContactProfileSchema, { userId: BigInt(nam), app: ContactApp.TELEGRAM, displayName: "Anh Nam", role: ContactRole.BOSS, department: "Kỹ thuật", aiSummary: "Hay hỏi tiến độ" })]);
		expect(await screen.findByDisplayValue("Kỹ thuật", {}, LONG)).toBeTruthy();
		expect(screen.getByDisplayValue("Hay hỏi tiến độ")).toBeTruthy();
	});
});
