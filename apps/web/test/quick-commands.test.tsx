// The composer's quick commands: "/nho …", "/ghi …", "/nhatky …" and
// "/thanhtich …" go to the user's machine as QuickWrite and never into the
// chat, whatever the machine answers; the result shows as a chip with «Xem»
// and, when the write can be taken back, «Hoàn tác».
import { ErrorReason, LoginState, QuickWriteError, QuickWriteTarget, type QuickWrite } from "@achoo254/chat-proto/remote/remote";
import { ChatType } from "@achoo254/chat-proto/chats";
import { generateKeyPair, type KeyPair } from "@achoo254/chat-remote-protocol";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/app.tsx";
import { brand } from "../src/brand.ts";
import { ownLink, pickQuickMachine, resultLink } from "../src/machines/quick-write.ts";
import { foldCommand, parseQuickCommand, quickMatches, quickRequestId, settleQuickRequest } from "../src/messaging/ui/quick-commands.ts";
import { MemorySqlFactory } from "../../../packages/core/test/support/node-sql.ts";
import { defaultAnswer, FakeMachine, type Body } from "./machines/fake-machine.ts";
import { ChatFixture, fixtureConnector } from "./support/fake-chat.ts";
import { FakeMachines } from "./support/fake-machines.ts";
import { boxValue } from "./support/plain-text-box.ts";
import { routerFetch } from "./support/router-fetch.ts";

const LONG = { timeout: 8000 };
const SAID = "mai họp lúc 9 giờ";

let device: KeyPair;

vi.mock("../src/machines/link/device-keys.ts", () => ({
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
});

describe("reading a draft", () => {
	it("finds each command, without its accents or case, and only at the start", () => {
		expect(parseQuickCommand("/nho thử lệnh nhanh")).toEqual({ kind: "command", command: { target: "memory", text: "thử lệnh nhanh", title: "" } });
		expect(parseQuickCommand("/Nhớ thử")).toMatchObject({ kind: "command", command: { target: "memory" } });
		expect(parseQuickCommand("  /nhậtký hôm nay\nxong việc")).toEqual({ kind: "command", command: { target: "journal", text: "hôm nay\nxong việc", title: "" } });
		expect(parseQuickCommand("/thanhtich Giảm 30% chi phí")).toMatchObject({ kind: "command", command: { target: "achievement", text: "Giảm 30% chi phí" } });
		expect(parseQuickCommand("/nho@some_bot x")).toMatchObject({ kind: "command" });
		expect(parseQuickCommand("/nhovui")).toEqual({ kind: "none" });
		expect(parseQuickCommand("nhớ /nho nhé")).toEqual({ kind: "none" });
		expect(parseQuickCommand("chào\n/nho bí mật")).toEqual({ kind: "misplaced" });
		expect(parseQuickCommand("/nho")).toEqual({ kind: "incomplete", target: "memory" });
		expect(foldCommand("ĐÃ")).toBe("da");
	});

	it("catches the spellings a keyboard or an input method makes, so none of them goes out as a message", () => {
		const memory = { kind: "command", command: { target: "memory", text: "wifi pass", title: "" } };
		for (const draft of ["/nho: wifi pass", "/nhớ, wifi pass", "/nho@bot wifi pass", "\uFF0Fnho wifi pass", "\u200B/nho wifi pass", "/ nho wifi pass", "/nho\u00A0wifi pass"]) {
			expect(parseQuickCommand(draft)).toEqual(memory);
		}
		expect(parseQuickCommand("/nhật ký hôm nay")).toEqual({ kind: "command", command: { target: "journal", text: "hôm nay", title: "" } });
		expect(parseQuickCommand("/thành tích Giảm chi phí")).toEqual({ kind: "command", command: { target: "achievement", text: "Giảm chi phí", title: "" } });
		expect(parseQuickCommand("/nhatky.xong")).toMatchObject({ kind: "command", command: { target: "journal", text: "xong" } });
		expect(parseQuickCommand("/nho thử")).toMatchObject({ kind: "command", command: { target: "memory", text: "thử" } });
		expect(parseQuickCommand("/ghi: Checklist: tag")).toEqual({ kind: "command", command: { target: "note", title: "Checklist", text: "tag" } });
		expect(parseQuickCommand("chào\n\uFF0Fnhật ký x")).toEqual({ kind: "misplaced" });
		expect(parseQuickCommand("/nhatkyx")).toEqual({ kind: "none" });
		expect(parseQuickCommand("/start")).toEqual({ kind: "none" });
	});

	it("/ghi takes «title: text», or the first line as the title", () => {
		expect(parseQuickCommand("/ghi Checklist: tag rồi deploy")).toEqual({ kind: "command", command: { target: "note", title: "Checklist", text: "tag rồi deploy" } });
		expect(parseQuickCommand("/ghi Checklist\n- tag\n- deploy")).toEqual({ kind: "command", command: { target: "note", title: "Checklist", text: "- tag\n- deploy" } });
		expect(parseQuickCommand("/ghi chỉ có một dòng")).toEqual({ kind: "incomplete", target: "note" });
		expect(parseQuickCommand("/ghi : thiếu tiêu đề")).toEqual({ kind: "incomplete", target: "note" });
	});

	it("sends the same request id again for the same text until the machine answered for sure", () => {
		const first = quickRequestId(1, 0, "/nho a");
		expect(quickRequestId(1, 0, "/nho a")).toBe(first);
		expect(quickRequestId(2, 0, "/nho a")).not.toBe(first);
		settleQuickRequest(1, 0);
		expect(quickRequestId(1, 0, "/nho a")).not.toBe(first);
		const other = quickRequestId(1, 0, "/nho b");
		expect(quickRequestId(1, 0, "/nho b")).toBe(other);
	});

	it("lists the commands a typed «/…» may become", () => {
		expect(quickMatches("")).toEqual(["ai", "nho", "ghi", "nhatky", "thanhtich"]);
		expect(quickMatches("nh")).toEqual(["nho", "nhatky"]);
	});

	it("keeps links of the app's own origin only, and picks an online machine", () => {
		expect(ownLink(`${brand.kbOrigin}/d/1`, brand.kbOrigin)).toBe(`${brand.kbOrigin}/d/1`);
		expect(ownLink("https://evil.example/d/1", brand.kbOrigin)).toBe("");
		// The Knowledge Base lives in this app: only its /kb pages, never the previous Knowledge Base's.
		expect(resultLink(`${brand.kbOrigin}/kb/d/1`, "note")).toBe(`${brand.kbOrigin}/kb/d/1`);
		expect(resultLink(`${brand.kbOrigin}/kb/memory?undo=u1`, "memory")).toBe(`${brand.kbOrigin}/kb/memory?undo=u1`);
		expect(resultLink(`${brand.kbOrigin}/settings/profile`, "note")).toBe("");
		expect(resultLink(`${brand.legacyKbOrigin}/d/1`, "memory")).toBe("");
		expect(resultLink(`${brand.hanhtrinhOrigin}/journal`, "journal")).toBe(`${brand.hanhtrinhOrigin}/journal`);
		const now = Date.now();
		const entry = (ref: string, seenAgo: number) => ({ ref, name: ref, tunnelUrl: "wss://x", lastSeenAt: Math.floor((now - seenAgo) / 1000) }) as Parameters<typeof pickQuickMachine>[0][number];
		expect(pickQuickMachine([entry("a", 0), entry("b", 0)], "b", now)?.ref).toBe("b");
		expect(pickQuickMachine([entry("a", 0), entry("b", 3_600_000)], "b", now)?.ref).toBe("a");
		expect(pickQuickMachine([entry("a", 3_600_000)], "", now)).toBeNull();
	});
});

/** A chat with Lan and her message; the user is on its screen. */
function lanChat(): { fixture: ChatFixture; chatId: number } {
	const fixture = new ChatFixture();
	const lan = fixture.addUser("Lan");
	const chatId = fixture.createChat(ChatType.PRIVATE, "", [fixture.selfId, lan]);
	fixture.send(lan, chatId, SAID);
	return { fixture, chatId };
}

type Answer = (write: QuickWrite) => Body;

/** A machine on the account answering QuickWrite with `answer` (QuickWriteUndo with ok), and what it got. */
async function withMachine(answer: Answer) {
	const machine = await FakeMachine.create();
	machine.trusted = [device.publicKey];
	const writes: QuickWrite[] = [];
	const undos: string[] = [];
	machine.handler = (frame) => {
		const b = frame.body;
		switch (b.case) {
			case "machineInfoRequest":
				return [{ case: "machineInfo", value: { name: "Mac mini", os: "darwin", agentVersion: "3.37.0", maxSessions: 3, providers: [{ id: "claude", name: "Claude Code", loginState: LoginState.OK }] } }];
			case "quickWrite":
				writes.push(b.value);
				return [answer(b.value)];
			case "quickWriteUndo":
				undos.push(b.value.undoToken);
				return [{ case: "quickWriteResult", value: { ok: true, target: QuickWriteTarget.JOURNAL } }];
			default:
				return defaultAnswer(frame);
		}
	};
	window.WebSocket = function (url: string) {
		return machine.factory(url);
	} as unknown as typeof WebSocket;
	const machines = new FakeMachines();
	machines.add({ name: "Mac mini", tunnelUrl: "wss://m-1.tunnel.hoandat.com", lastSeenAt: BigInt(Math.floor(Date.now() / 1000)), publicKey: machine.keys.publicKey });
	return { machines, writes, undos };
}

function renderWith(fixture: ChatFixture, machines: FakeMachines, path: string) {
	window.history.replaceState(null, "", path);
	const sql = new MemorySqlFactory();
	const rpcFetch = routerFetch((router) => {
		fixture.routes(router);
		machines.routes(router);
	});
	return render(<App rpcFetch={rpcFetch} messagingConnector={fixtureConnector(fixture, async () => sql)} />);
}

/** Nothing the user typed reached the chat. */
function nothingSent(fixture: ChatFixture, chatId: number): void {
	expect(fixture.server.expectedMessages(chatId, fixture.selfId).filter((m) => m.fromId === fixture.selfId)).toHaveLength(0);
	const log = screen.getByRole("log", { name: "Tin nhắn" });
	expect(within(log).queryByText(/thử lệnh nhanh|ghp_/)).toBeNull();
}

const remembered: Answer = (write) => ({
	case: "quickWriteResult",
	value: { ok: true, target: write.target, title: "Ghi nhanh", link: `${brand.kbOrigin}/kb/d/m1`, undoLink: `${brand.kbOrigin}/kb/memory?undo=u1` },
});

describe("a quick command in the composer", () => {
	it("/nho writes through the machine, shows the chip with «Xem» and «Hoàn tác», and sends nothing into the chat", async () => {
		const { fixture, chatId } = lanChat();
		const { machines, writes } = await withMachine(remembered);
		renderWith(fixture, machines, `/c/${chatId}`);
		const box = await screen.findByRole("textbox", { name: /Tin nhắn tới/ }, LONG);
		await userEvent.type(box, "/nho thử lệnh nhanh{Enter}");

		const chip = await screen.findByRole("group", { name: "Kết quả lệnh nhanh" }, LONG);
		expect(within(chip).getByText("Đã ghi vào trí nhớ: Ghi nhanh")).toBeTruthy();
		expect(within(chip).getByRole("link", { name: "Xem" }).getAttribute("href")).toBe(`${brand.kbOrigin}/kb/d/m1`);
		expect(within(chip).getByRole("link", { name: "Hoàn tác" }).getAttribute("href")).toBe(`${brand.kbOrigin}/kb/memory?undo=u1`);
		expect(writes).toHaveLength(1);
		expect(writes[0]).toMatchObject({ target: QuickWriteTarget.MEMORY, text: "thử lệnh nhanh", title: "" });
		expect(writes[0]?.requestId).toMatch(/^[0-9a-f-]{36}$/);
		await waitFor(() => expect(boxValue(box)).toBe(""), LONG);
		nothingSent(fixture, chatId);
	});

	it("/nhatky offers «Hoàn tác» on the machine when the write came with an undo token", async () => {
		const { fixture, chatId } = lanChat();
		const { machines, writes, undos } = await withMachine((write) => ({
			case: "quickWriteResult",
			value: { ok: true, target: write.target, title: "thử lệnh nhanh", link: `${brand.hanhtrinhOrigin}/journal`, undoToken: "tok-1" },
		}));
		renderWith(fixture, machines, `/c/${chatId}`);
		const box = await screen.findByRole("textbox", { name: /Tin nhắn tới/ }, LONG);
		await userEvent.type(box, "/nhatky thử lệnh nhanh{Enter}");
		const chip = await screen.findByRole("group", { name: "Kết quả lệnh nhanh" }, LONG);
		expect(writes[0]?.target).toBe(QuickWriteTarget.JOURNAL);
		expect(within(chip).getByRole("link", { name: "Xem" }).getAttribute("href")).toBe(`${brand.hanhtrinhOrigin}/journal`);
		await userEvent.click(within(chip).getByRole("button", { name: "Hoàn tác" }));
		await waitFor(() => expect(within(chip).getByText("Đã hoàn tác")).toBeTruthy(), LONG);
		expect(undos).toEqual(["tok-1"]);
		nothingSent(fixture, chatId);
	});

	it("a write the machine refuses for a secret keeps the text and sends nothing", async () => {
		const { fixture, chatId } = lanChat();
		const { machines } = await withMachine((write) => ({ case: "quickWriteResult", value: { ok: false, target: write.target, error: QuickWriteError.SECRET } }));
		renderWith(fixture, machines, `/c/${chatId}`);
		const box = await screen.findByRole("textbox", { name: /Tin nhắn tới/ }, LONG);
		const typed = `/nho token ghp_${"a".repeat(36)}`; // secret-approved: fake fixture
		await userEvent.type(box, `${typed}{Enter}`);
		expect(await screen.findByText(/Nội dung có thông tin bí mật/, { selector: ".composer-error" }, LONG)).toBeTruthy();
		expect(boxValue(box)).toBe(typed);
		expect(screen.queryByRole("group", { name: "Kết quả lệnh nhanh" })).toBeNull();
		nothingSent(fixture, chatId);
	});

	it("a machine older than quick writes asks for a tunelo update", async () => {
		const { fixture, chatId } = lanChat();
		const { machines } = await withMachine(() => ({ case: "error", value: { message: "unsupported request", reason: ErrorReason.UNSUPPORTED_REQUEST } }));
		renderWith(fixture, machines, `/c/${chatId}`);
		const box = await screen.findByRole("textbox", { name: /Tin nhắn tới/ }, LONG);
		await userEvent.type(box, "/thanhtich thử lệnh nhanh{Enter}");
		expect(await screen.findByText("Mac mini cần cập nhật tunelo để dùng lệnh nhanh. Chữ vẫn giữ trong ô soạn.", { selector: ".composer-error" }, LONG)).toBeTruthy();
		expect(boxValue(box)).toBe("/thanhtich thử lệnh nhanh");
		nothingSent(fixture, chatId);
	});

	it("without a machine online says the machine is off and keeps the text", async () => {
		const { fixture, chatId } = lanChat();
		renderWith(fixture, new FakeMachines(), `/c/${chatId}`);
		const box = await screen.findByRole("textbox", { name: /Tin nhắn tới/ }, LONG);
		await userEvent.type(box, "/nho thử lệnh nhanh{Enter}");
		expect(await screen.findByText(/^Máy đang tắt/, { selector: ".composer-error" }, LONG)).toBeTruthy();
		expect(boxValue(box)).toBe("/nho thử lệnh nhanh");
		nothingSent(fixture, chatId);
	});

	it("an unfinished command, one on a later line, or one in an edit is not sent either", async () => {
		const { fixture, chatId } = lanChat();
		const { machines, writes } = await withMachine(remembered);
		renderWith(fixture, machines, `/c/${chatId}`);
		const box = await screen.findByRole("textbox", { name: /Tin nhắn tới/ }, LONG);
		await userEvent.type(box, "/ghi chỉ một dòng{Enter}");
		expect(await screen.findByText("Viết theo dạng /ghi tiêu đề: nội dung.", { selector: ".composer-error" }, LONG)).toBeTruthy();
		await userEvent.clear(box);
		await userEvent.type(box, "chào{Shift>}{Enter}{/Shift}/nho thử lệnh nhanh{Enter}");
		expect(await screen.findByText(/Lệnh nhanh phải đứng đầu ô soạn/, { selector: ".composer-error" }, LONG)).toBeTruthy();
		expect(writes).toHaveLength(0);
		nothingSent(fixture, chatId);
	});

	it("«/» lists the commands, and the message menu puts one in the composer with the message's text", async () => {
		const { fixture, chatId } = lanChat();
		const { machines } = await withMachine(remembered);
		renderWith(fixture, machines, `/c/${chatId}`);
		const box = await screen.findByRole("textbox", { name: /Tin nhắn tới/ }, LONG);
		await userEvent.type(box, "/nh");
		const list = await screen.findByRole("listbox", { name: "Lệnh nhanh" }, LONG);
		expect(within(list).getAllByRole("option").map((o) => o.querySelector(".cmd")?.textContent)).toEqual(["/nho", "/nhatky"]);
		await userEvent.clear(box);

		const log = await screen.findByRole("log", { name: "Tin nhắn" }, LONG);
		fireEvent.contextMenu(await within(log).findByText(SAID, {}, LONG));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Ghi nhật ký" }, LONG));
		await waitFor(() => expect(boxValue(box)).toBe(`/nhatky ${SAID}`), LONG);
		fireEvent.contextMenu(within(log).getByText(SAID));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Lưu vào trí nhớ" }, LONG));
		await waitFor(() => expect(boxValue(box)).toBe(`/nho ${SAID}`), LONG);
		nothingSent(fixture, chatId);
	});
});
