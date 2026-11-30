// Who the reply assistant shows: what an analysis says of one person never
// stands under another one's name (on the card, the bar, or in the profile
// form it fills in), also when the newest waiting message is not loaded; and
// the messages that come while the chat is open change who waits without
// spending a run.
import { create } from "@bufbuild/protobuf";
import { EventKeys } from "@achoo254/chat-core";
import { ChatType } from "@achoo254/chat-proto/chats";
import { ContactApp, ContactProfileSchema, ContactRole, ReplyTrigger } from "@achoo254/chat-proto/reply_assistant";
import { generateKeyPair, type KeyPair } from "@achoo254/chat-remote-protocol";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatFixture } from "../support/fake-chat.ts";
import { LONG, renderReply, ReplyServer, setup, workMachine } from "./reply-fixture.tsx";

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
	device = await generateKeyPair();
});

afterEach(() => {
	window.WebSocket = NativeWebSocket;
});

/** A Telegram group: Nam's question is analysed, then Lan's waits. Nothing runs by itself. */
async function openGroup(prepare: (reply: ReplyServer, people: { nam: number; lan: number }) => void) {
	const fixture = new ChatFixture();
	const nam = fixture.addUser("Nam TG");
	const lan = fixture.addUser("Lan TG");
	const chatId = fixture.createChat(ChatType.GROUP, "Nhóm việc", [fixture.selfId, nam, lan], { externalApp: "telegram" });
	fixture.send(nam, chatId, "MR xong chưa?");
	fixture.send(lan, chatId, "Anh ơi duyệt giúp em");
	const reply = new ReplyServer(nam);
	reply.trigger = ReplyTrigger.MANUAL;
	reply.pendingSeqs = [2n];
	reply.pendingFrom = lan;
	prepare(reply, { nam, lan });
	const work = await workMachine(device);
	const app = renderReply(fixture, work.machines, reply, `/c/${chatId}`);
	const card = await screen.findByRole("region", { name: "Trợ lý trả lời" }, LONG);
	await within(card).findByText("Hỏi tiến độ MR", {}, LONG);
	const part = (id: string) => card.querySelector<HTMLElement>(`[data-id="${id}"]`);
	const bar = () => screen.getByRole("button", { name: /^Trợ lý trả lời:/ });
	return { fixture, chatId, nam, lan, reply, ...work, ...app, card, part, bar };
}

describe("who the reply assistant shows", () => {
	it("keeps the analysis of one person apart from the one who waits now", async () => {
		const { card, part, bar } = await openGroup((reply) => {
			reply.inContacts = false;
		});
		const waiting = part("reply-asker");
		expect(waiting?.textContent).toContain("Lan TG");
		expect(waiting?.textContent).not.toContain("Sếp của nhóm");
		expect(within(card).getByText("Chưa phân tích tin mới của Lan TG.")).toBeTruthy();
		// The old result says whose it is, before what they need.
		const previous = part("reply-previous");
		expect(previous?.textContent).toContain("Nam TG");
		expect(previous?.textContent).toContain("Sếp của nhóm");
		expect((previous?.compareDocumentPosition(part("reply-intent") as Node) ?? 0) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(bar().textContent).toContain("Lan TG");
		expect(bar().textContent).not.toContain("Hỏi tiến độ MR");

		// Adding who waits fills in nothing of the analysed person.
		await userEvent.click(within(card).getByRole("button", { name: "Thêm vào danh bạ" }));
		expect((await screen.findByLabelText<HTMLInputElement>("Tên hiển thị", {}, LONG)).value).toBe("Lan TG");
		expect(screen.getByLabelText<HTMLSelectElement>("Vai").value).toBe("");
		expect(screen.getByLabelText<HTMLInputElement>(/Dự án/).value).toBe("");
	});

	it("knows who waits when their message is not loaded, and names nobody when the server does not say", async () => {
		const said = await openGroup((reply) => {
			reply.pendingSeqs = [999n];
		});
		expect(said.part("reply-asker")?.textContent).toContain("Lan TG");
		expect(said.part("reply-previous")?.textContent).toContain("Anh Nam");
	});

	it("names nobody when an older server does not say and the message is not loaded", async () => {
		const { card, part, bar } = await openGroup((reply) => {
			reply.pendingSeqs = [999n];
			reply.pendingFrom = 0;
		});
		expect(part("reply-asker")).toBeNull();
		expect(within(card).getByText("Có tin mới chưa phân tích.")).toBeTruthy();
		expect(part("reply-previous")?.textContent).toContain("Anh Nam");
		expect(bar().textContent).not.toContain("Anh Nam");
	});

	it("gives a result that names no account to nobody who waits", async () => {
		for (const [name, title] of [["Nam", "Kết quả cũ, về Nam"], ["", "Kết quả của lần phân tích trước"]] as const) {
			const { part } = await openGroup((reply) => {
				reply.asker = 0;
				reply.askerName = name;
			});
			expect(part("reply-asker")?.textContent).toContain("Lan TG");
			expect(part("reply-previous")?.textContent).toContain(title);
			expect(part("reply-previous")?.textContent).not.toContain("Lan TG");
			cleanup();
		}
	});

	it("shows one person with their analysis once nothing new waits", async () => {
		const { card, part, bar } = await openGroup((reply) => {
			reply.pending = false;
			reply.inContacts = false;
		});
		expect(part("reply-asker")?.textContent).toContain("Nam TG");
		expect(part("reply-asker")?.textContent).toContain("Sếp của nhóm");
		expect(part("reply-previous")).toBeNull();
		expect(bar().textContent).toContain("Nam TG: Hỏi tiến độ MR");
		await userEvent.click(within(card).getByRole("button", { name: "Thêm vào danh bạ" }));
		expect((await screen.findByLabelText<HTMLInputElement>(/Dự án/, {}, LONG)).value).toBe("Dự án của Nam");
	});

	it("says a newer message of the same person is not analysed yet", async () => {
		const { card, part } = await openGroup((reply, { nam }) => {
			reply.pendingFrom = nam;
		});
		expect(part("reply-asker")?.textContent).toContain("Anh Nam");
		expect(within(card).getByText("Chưa phân tích tin mới của Anh Nam.")).toBeTruthy();
	});
});

describe("a private chat", () => {
	it("gives nothing of someone else the analysis is about to the other person", async () => {
		const { fixture, chatId, reply } = setup("telegram");
		const other = fixture.addUser("Chi TG");
		reply.asker = other;
		reply.askerName = "Chi";
		reply.pending = false;
		reply.inContacts = false;
		const { machines } = await workMachine(device);
		renderReply(fixture, machines, reply, `/c/${chatId}`);
		const card = await screen.findByRole("region", { name: "Trợ lý trả lời" }, LONG);
		await within(card).findByText("Hỏi tiến độ MR", {}, LONG);
		const asker = card.querySelector('[data-id="reply-asker"]');
		expect(asker?.textContent).toContain("Nam TG");
		expect(asker?.textContent).not.toContain("Sếp của nhóm");
		// Nothing newer waits: the result is not an old one, it is about someone else.
		expect(card.querySelector('[data-id="reply-previous"]')?.textContent).toContain("Kết quả phân tích, về Chi");
		expect(screen.getByRole("button", { name: /^Trợ lý trả lời:/ }).textContent).not.toContain("Nam TG");
		await userEvent.click(within(card).getByRole("button", { name: "Thêm vào danh bạ" }));
		expect((await screen.findByLabelText<HTMLInputElement>("Tên hiển thị", {}, LONG)).value).toBe("Nam TG");
		expect(screen.getByLabelText<HTMLInputElement>(/Dự án/).value).toBe("");
	});
});

describe("an open chat", () => {
	it("never spends a run on a message that came while it was open, whatever is announced later", async () => {
		const { fixture, chatId, lan, reply, analyses, part, events } = await openGroup((r) => {
			r.pending = false;
			r.trigger = ReplyTrigger.OPEN;
		});
		reply.pending = true;
		reply.pendingSeqs = [3n];
		await act(async () => {
			fixture.send(lan, chatId, "tin mới");
			events().emit(EventKeys.message(chatId, 3));
		});
		await waitFor(() => expect(part("reply-asker")?.textContent).toContain("Lan TG"), LONG);
		for (const key of [EventKeys.contactProfiles, EventKeys.chatAnalysis(chatId)]) {
			const reads = reply.asked.length;
			act(() => events().emit(key));
			await waitFor(() => expect(reply.asked.length).toBeGreaterThan(reads), LONG);
			await act(() => new Promise((resolve) => setTimeout(resolve, 400)));
		}
		expect(analyses).toHaveLength(0);
	});

	it("follows a message that comes during its first read", async () => {
		const fixture = new ChatFixture();
		const nam = fixture.addUser("Nam TG");
		const lan = fixture.addUser("Lan TG");
		const chatId = fixture.createChat(ChatType.GROUP, "Nhóm việc", [fixture.selfId, nam, lan], { externalApp: "telegram" });
		fixture.send(nam, chatId, "MR xong chưa?");
		const reply = new ReplyServer(nam);
		reply.trigger = ReplyTrigger.MANUAL;
		reply.pending = false;
		let answer = (): void => undefined;
		reply.read = new Promise((resolve) => (answer = resolve));
		const { machines } = await workMachine(device);
		const { events } = renderReply(fixture, machines, reply, `/c/${chatId}`);
		await waitFor(() => expect(reply.asked.length).toBe(1), LONG);
		await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
		reply.pending = true;
		reply.pendingSeqs = [2n];
		reply.pendingFrom = lan;
		act(() => events().emit(EventKeys.message(chatId, 2)));
		await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
		await act(async () => answer());
		const card = await screen.findByRole("region", { name: "Trợ lý trả lời" }, LONG);
		await waitFor(() => expect(card.querySelector('[data-id="reply-asker"]')?.textContent).toContain("Lan TG"), LONG);
	});

	it("follows a message that comes after its first read failed", async () => {
		const fixture = new ChatFixture();
		const nam = fixture.addUser("Nam TG");
		const lan = fixture.addUser("Lan TG");
		const chatId = fixture.createChat(ChatType.GROUP, "Nhóm việc", [fixture.selfId, nam, lan], { externalApp: "telegram" });
		fixture.send(nam, chatId, "MR xong chưa?");
		const reply = new ReplyServer(nam);
		reply.trigger = ReplyTrigger.MANUAL;
		reply.down = true;
		const { machines } = await workMachine(device);
		const { events } = renderReply(fixture, machines, reply, `/c/${chatId}`);
		await waitFor(() => expect(reply.asked.length).toBeGreaterThan(0), LONG);
		await act(() => new Promise((resolve) => setTimeout(resolve, 1000)));
		const reads = reply.asked.length;
		reply.down = false;
		reply.pendingSeqs = [2n];
		reply.pendingFrom = lan;
		act(() => events().emit(EventKeys.message(chatId, 2)));
		await waitFor(() => expect(reply.asked.length).toBeGreaterThan(reads), LONG);
		const card = await screen.findByRole("region", { name: "Trợ lý trả lời" }, LONG);
		await waitFor(() => expect(card.querySelector('[data-id="reply-asker"]')?.textContent).toContain("Lan TG"), LONG);
	});

	it("says whose summary AI leaves alone, whoever waits, and follows what is hidden from AI without a run", async () => {
		const { reply, analyses, part, events, lan } = await openGroup((r) => {
			r.pending = false;
			r.trigger = ReplyTrigger.OPEN;
		});
		expect(part("reply-asker")?.textContent).toContain("Anh Nam");
		expect(part("reply-withheld")).toBeNull();
		reply.withheld = [{ id: lan, name: "Chị Lan" }];
		reply.pending = true;
		act(() => events().emit(EventKeys.hiddenFromAi));
		await waitFor(() => expect(part("reply-withheld")).not.toBeNull(), LONG);
		const notice = within(part("reply-withheld") as HTMLElement);
		expect(notice.getByText("Chị Lan: AI chưa dùng và chưa cập nhật tóm tắt và chủ đề.")).toBeTruthy();
		expect(part("reply-withheld")?.textContent).not.toContain("Nam");
		expect(part("reply-withheld")?.textContent).toContain("AI sẽ đọc phần vừa nhập");
		await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
		expect(analyses).toEqual([]);
		await userEvent.click(notice.getByRole("button", { name: "Mở hồ sơ Chị Lan" }));
		expect(await screen.findByRole("dialog", {}, LONG)).toBeTruthy();
		reply.withheld = [];
	});

	it("does not keep reading while messages keep coming: one read at a time, and one after the last", async () => {
		const { chatId, nam, reply, part, events } = await openGroup(() => undefined);
		await act(() => new Promise((resolve) => setTimeout(resolve, 1000)));
		const reads = reply.asked.length;
		let answer = (): void => undefined;
		reply.read = new Promise((resolve) => (answer = resolve));
		for (let i = 0; i < 4; i++) {
			act(() => events().emit(EventKeys.message(chatId, 2)));
			await act(() => new Promise((resolve) => setTimeout(resolve, 500)));
		}
		expect(reply.asked.length - reads).toBe(1);
		reply.pendingFrom = nam;
		await act(async () => answer());
		await waitFor(() => expect(part("reply-asker")?.textContent).toContain("Anh Nam"), LONG);
		expect(reply.asked.length - reads).toBe(2);
	});

	it("follows messages that come, in one read for a burst, and spends no run", async () => {
		const { fixture, chatId, lan, reply, analyses, part, events } = await openGroup((r) => {
			r.pending = false;
			r.trigger = ReplyTrigger.OPEN;
		});
		expect(part("reply-asker")?.textContent).toContain("Anh Nam");
		const reads = reply.asked.length;
		reply.pending = true;
		reply.pendingSeqs = [3n];
		await act(async () => {
			for (const text of ["một", "hai", "ba", "bốn"]) fixture.send(lan, chatId, text);
			for (let seq = 3; seq < 7; seq++) events().emit(EventKeys.message(chatId, seq));
		});
		await waitFor(() => expect(part("reply-asker")?.textContent).toContain("Lan TG"), LONG);
		expect(reply.asked.length - reads).toBeLessThanOrEqual(3);

		// Deleted or no longer a question to the user: nobody waits any more.
		reply.pending = false;
		act(() => events().emit(EventKeys.message(chatId, 3)));
		await waitFor(() => expect(part("reply-asker")?.textContent).toContain("Anh Nam"), LONG);
		await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
		expect(analyses).toHaveLength(0);
	});

	it("reads nothing again for messages the analysis has read", async () => {
		const { chatId, reply, events } = await openGroup(() => undefined);
		// The messages loaded with the chat are followed first.
		await act(() => new Promise((resolve) => setTimeout(resolve, 1000)));
		const reads = reply.asked.length;
		act(() => {
			events().emit(EventKeys.message(chatId, 1));
			events().emit(EventKeys.message(chatId + 1, 5));
		});
		await act(() => new Promise((resolve) => setTimeout(resolve, 1000)));
		expect(reply.asked.length).toBe(reads);
	});

	it("does not name who waited before while it reads who waits now", async () => {
		const { chatId, reply, nam, lan, part, events } = await openGroup(() => undefined);
		expect(part("reply-asker")?.textContent).toContain("Lan TG");
		let answer = (): void => undefined;
		reply.read = new Promise((resolve) => (answer = resolve));
		reply.pendingFrom = nam;
		act(() => events().emit(EventKeys.message(chatId, 2)));
		await waitFor(() => expect(part("reply-asker")).toBeNull(), LONG);
		await act(async () => answer());
		await waitFor(() => expect(part("reply-asker")?.textContent).toContain("Anh Nam"), LONG);
		expect(lan).not.toBe(nam);
	});

	it("reads again after the account was synced anew, without spending a run", async () => {
		const { reply, analyses, part, events } = await openGroup((r) => {
			r.pending = false;
			r.trigger = ReplyTrigger.OPEN;
		});
		reply.pending = true;
		act(() => events().emit(EventKeys.accountReset));
		await waitFor(() => expect(part("reply-asker")?.textContent).toContain("Lan TG"), LONG);
		await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
		expect(analyses).toHaveLength(0);
	});

	it("reads again when a profile is saved here, also when the server's hint is lost", async () => {
		const { reply, card, nam } = await openGroup((r) => {
			r.pending = false;
			r.inContacts = false;
		});
		reply.upserted = (req) => create(ContactProfileSchema, { userId: req.userId, app: ContactApp.TELEGRAM, displayName: req.displayName, role: ContactRole.BOSS });
		const reads = reply.asked.length;
		await userEvent.click(within(card).getByRole("button", { name: "Thêm vào danh bạ" }));
		await userEvent.click(await screen.findByRole("button", { name: "Lưu" }, LONG));
		await waitFor(() => expect(reply.asked.length).toBeGreaterThan(reads), LONG);
		expect(nam).toBeGreaterThan(0);
	});
});
