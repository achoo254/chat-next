// Messages between AI sessions of the account's machines: a waiting message
// shows where it came from (written by an AI) and its text, and is put into
// the session for itself or the whole pair, or dropped; an allowed pair is
// revoked; "Chuyển sang phiên…" sends the text to the session picked on the
// machine picked; the link keeps each thread's state as the machine sends it.
import { create } from "@bufbuild/protobuf";
import {
	ErrorCode,
	ErrorReason,
	PendingSessionMessageSchema,
	SessionMessagesStateSchema,
	SessionPairSchema,
	type Frame,
	type SessionMessagesState,
} from "@achoo254/chat-proto/remote/remote";
import { generateKeyPair } from "@achoo254/chat-remote-protocol";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../src/i18n/i18n.tsx";
import { SessionMessagesDock } from "../../src/machines/cards/session-message.tsx";
import { viMachines } from "../../src/machines/copy-vi.ts";
import { MachineLink, RemoteError } from "../../src/machines/link/machine-link.ts";
import { machineErrorText } from "../../src/machines/machine-errors.ts";
import { ForwardDialog, forwardTargets, type ForwardTarget } from "../../src/machines/session-forward.tsx";
import type { MachineView } from "../../src/machines/use-machines.ts";
import { defaultAnswer, FakeMachine, until } from "./fake-machine.ts";

const wrap = (node: ReactNode) => render(<I18nProvider>{node}</I18nProvider>);
type Req = Parameters<MachineLink["request"]>[0];

function fakeLink(answer: (req: Req) => Promise<Frame> = () => Promise.resolve({} as Frame)) {
	const sent: Req[] = [];
	return { sent, link: { request: (req: Req) => (sent.push(req), answer(req)) } };
}

const waiting = (): SessionMessagesState =>
	create(SessionMessagesStateSchema, {
		threadId: "b1",
		messages: [
			create(PendingSessionMessageSchema, {
				id: "m1",
				fromMachineId: 7n,
				fromMachine: "Mac mini",
				fromThread: "a1",
				fromTitle: "Sửa CSS",
				text: "Dòng một\nDòng hai **không phải markdown**",
				at: 1_000n,
				expiresAt: 86_401_000n,
			}),
		],
		pairs: [create(SessionPairSchema, { peerMachineId: 9n, peerMachine: "PC", peerThread: "p1", peerTitle: "Viết test" })],
	});

describe("a message from another machine's session", () => {
	it("says where it came from and shows its text as it came", () => {
		const { link } = fakeLink();
		wrap(<SessionMessagesDock link={link} threadId="b1" state={waiting()} ai="Claude Code" />);
		expect(screen.getByText("Từ phiên «Sửa CSS» trên máy Mac mini · do AI viết, không phải chủ")).toBeTruthy();
		const text = document.querySelector(".mx-session-msg-text");
		expect(text?.textContent).toBe("Dòng một\nDòng hai **không phải markdown**");
		expect(text?.querySelector("strong")).toBeNull();
		expect(screen.getByText(/^Tự bỏ lúc /)).toBeTruthy();
	});

	it("is put into the session for this message only by default", async () => {
		const { link, sent } = fakeLink();
		wrap(<SessionMessagesDock link={link} threadId="b1" state={waiting()} ai="Claude Code" />);
		await userEvent.click(screen.getByRole("button", { name: "Đưa vào phiên" }));
		await waitFor(() => expect(sent).toEqual([{ case: "sessionMessageDecide", value: { id: "m1", accept: true, wholeSession: false } }]));
	});

	it("lets the whole pair of sessions talk on when the owner picks «Cả phiên»", async () => {
		const { link, sent } = fakeLink();
		wrap(<SessionMessagesDock link={link} threadId="b1" state={waiting()} ai="Claude Code" />);
		await userEvent.click(screen.getByRole("radio", { name: /Cả phiên/ }));
		await userEvent.click(screen.getByRole("button", { name: "Đưa vào phiên" }));
		await waitFor(() => expect(sent).toEqual([{ case: "sessionMessageDecide", value: { id: "m1", accept: true, wholeSession: true } }]));
	});

	it("drops it, never for the whole session", async () => {
		const { link, sent } = fakeLink();
		wrap(<SessionMessagesDock link={link} threadId="b1" state={waiting()} ai="Claude Code" />);
		await userEvent.click(screen.getByRole("radio", { name: /Cả phiên/ }));
		await userEvent.click(screen.getByRole("button", { name: "Bỏ" }));
		await waitFor(() => expect(sent).toEqual([{ case: "sessionMessageDecide", value: { id: "m1", accept: false, wholeSession: false } }]));
	});

	it("says why the machine refused", async () => {
		const { link } = fakeLink(() => Promise.reject(new RemoteError(ErrorCode.INVALID, "off", ErrorReason.SESSION_MESSAGES_OFF)));
		wrap(<SessionMessagesDock link={link} threadId="b1" state={waiting()} ai="Claude Code" />);
		await userEvent.click(screen.getByRole("button", { name: "Đưa vào phiên" }));
		expect((await screen.findByRole("alert")).textContent).toBe(viMachines.errors.reasons.sessionMessagesOff);
	});

	it("shows nothing while the machine has said nothing, or nothing waits", () => {
		const { link } = fakeLink();
		const { container } = wrap(<SessionMessagesDock link={link} threadId="b1" state={undefined} ai="Claude Code" />);
		expect(container.querySelector("[data-id=session-messages]")).toBeNull();
		const empty = create(SessionMessagesStateSchema, { threadId: "b1" });
		wrap(<SessionMessagesDock link={link} threadId="b1" state={empty} ai="Claude Code" />);
		expect(document.querySelector("[data-id=session-messages]")).toBeNull();
	});
});

describe("a pair allowed for the whole session", () => {
	it("is listed and revoked", async () => {
		const { link, sent } = fakeLink();
		wrap(<SessionMessagesDock link={link} threadId="b1" state={waiting()} ai="Claude Code" />);
		const row = screen.getByText("Phiên «Viết test» trên máy PC được gửi thẳng").closest("[data-id=session-pair]");
		expect(row).not.toBeNull();
		await userEvent.click(within(row as HTMLElement).getByRole("button", { name: "Thu hồi" }));
		await waitFor(() => expect(sent).toEqual([{ case: "sessionPairRevoke", value: { threadId: "b1", peerMachineId: 9n, peerThread: "p1" } }]));
	});
});

describe("Chuyển sang phiên…", () => {
	const source = { machineRef: "1", machine: "Mac mini", threadId: "a1", title: "Sửa CSS" };

	it("sends the text to the session picked on the machine picked, and says so", async () => {
		const mac = fakeLink();
		const pc = fakeLink();
		const targets: ForwardTarget[] = [
			{ ref: "1", name: "Mac mini", link: mac.link, threads: [{ id: "a1", title: "Sửa CSS", archived: false }] },
			{
				ref: "2",
				name: "PC",
				link: pc.link,
				threads: [
					{ id: "p0", title: "Cũ", archived: true },
					{ id: "p1", title: "Viết test", archived: false },
					{ id: "p2", title: "Build", archived: false },
				],
			},
		];
		const onForwarded = vi.fn();
		const onClose = vi.fn();
		wrap(<ForwardDialog text="Kết quả: 3 lỗi" source={source} targets={targets} onClose={onClose} onForwarded={onForwarded} />);
		// Another machine first; this session itself is never offered, nor an archived one.
		expect((screen.getByRole("combobox", { name: "Máy" }) as HTMLSelectElement).value).toBe("2");
		const sessions = screen.getByRole("combobox", { name: "Phiên" });
		expect(within(sessions).getAllByRole("option").map((o) => o.textContent)).toEqual(["Viết test", "Build"]);
		await userEvent.selectOptions(sessions, "p2");
		await userEvent.click(screen.getByRole("button", { name: "Chuyển" }));
		await waitFor(() => expect(onClose).toHaveBeenCalled());
		expect(pc.sent).toEqual([{ case: "sessionMessageForward", value: { toThread: "p2", text: "Kết quả: 3 lỗi", fromMachine: "Mac mini", fromThread: "a1", fromTitle: "Sửa CSS" } }]);
		expect(mac.sent).toEqual([]);
		expect(onForwarded).toHaveBeenCalledWith("Đã chuyển sang phiên «Build» trên PC");
	});

	it("offers this machine's other sessions too, and says when the machine's tunelo does not know forwarding", async () => {
		const mac = fakeLink(() => Promise.reject(new RemoteError(ErrorCode.INVALID, "unknown", ErrorReason.UNSUPPORTED_REQUEST)));
		const targets: ForwardTarget[] = [{ ref: "1", name: "Mac mini", link: mac.link, threads: [{ id: "a1", title: "Sửa CSS", archived: false }, { id: "a2", title: "", archived: false }] }];
		const onClose = vi.fn();
		wrap(<ForwardDialog text="xin chào" source={source} targets={targets} onClose={onClose} onForwarded={() => undefined} />);
		await userEvent.click(screen.getByRole("button", { name: "Chuyển" }));
		expect((await screen.findByRole("alert")).textContent).toBe(viMachines.errors.reasons.unsupportedRequest);
		expect(mac.sent).toMatchObject([{ case: "sessionMessageForward", value: { toThread: "a2" } }]);
		expect(onClose).not.toHaveBeenCalled();
	});

	it("sends nothing too long for the machine", () => {
		const targets: ForwardTarget[] = [{ ref: "2", name: "PC", link: fakeLink().link, threads: [{ id: "p1", title: "x", archived: false }] }];
		wrap(<ForwardDialog text={"é".repeat(16_385)} source={source} targets={targets} onClose={() => undefined} onForwarded={() => undefined} />);
		expect(screen.getByText(viMachines.sessionMessages.tooLong)).toBeTruthy();
		expect((screen.getByRole("button", { name: "Chuyển" }) as HTMLButtonElement).disabled).toBe(true);
	});

	it("says when no machine is online", () => {
		wrap(<ForwardDialog text="x" source={source} targets={[]} onClose={() => undefined} onForwarded={() => undefined} />);
		expect(screen.getByText(viMachines.sessionMessages.forwardNoMachine)).toBeTruthy();
	});

	it("offers only machines online whose tunelo takes a forwarded text", () => {
		const view = (ref: string, version: string, on = true) =>
			({
				entry: { ref, name: ref, agentVersion: version },
				link: {},
				state: { info: null, threads: [] },
				conn: { kind: on ? "on" : "off" },
			}) as unknown as MachineView;
		const refs = forwardTargets([view("old", "3.95.0"), view("new", "3.96.0"), view("asleep", "3.96.0", false), view("unknown", "")]).map((x) => x.ref);
		expect(refs).toEqual(["new"]);
	});
});

describe("the link", () => {
	it("keeps each thread's waiting messages as the machine sends them, also unasked", async () => {
		const machine = await FakeMachine.create();
		const device = await generateKeyPair();
		machine.trusted = [device.publicKey];
		machine.handler = (frame, socket) => {
			if (frame.body.case === "sessionMessagesList") {
				// Answered, then changed later on the machine (a new message came).
				setTimeout(() => machine.send(socket, { case: "sessionMessagesState", value: { threadId: "b1", messages: [{ id: "m2", text: "mới" }] } }), 0);
				return [{ case: "sessionMessagesState", value: { threadId: "b1", messages: [{ id: "m1", text: "cũ" }] } }];
			}
			return defaultAnswer(frame);
		};
		const l = new MachineLink({
			device: () => Promise.resolve(device),
			expectedKey: () => machine.keys.publicKey,
			tunnelUrl: () => "wss://abc.tunnel.hoandat.com",
			refreshTunnel: () => Promise.resolve("wss://abc.tunnel.hoandat.com"),
			socket: machine.factory,
			random: () => 0,
		});
		l.start();
		await until(() => l.snapshot().status.kind === "open", "open");
		await l.request({ case: "sessionMessagesList", value: { threadId: "b1" } });
		await until(() => l.snapshot().sessionMessages.get("b1")?.messages[0]?.id === "m2", "unasked state");
		l.stop();
	});
});

describe("the wording", () => {
	it("says what the receiving machine refused", () => {
		const off = new RemoteError(ErrorCode.INVALID, "", ErrorReason.SESSION_MESSAGES_OFF);
		const limit = new RemoteError(ErrorCode.INVALID, "", ErrorReason.SESSION_MESSAGE_LIMIT);
		expect(machineErrorText(viMachines, off, "")).toContain("tunelo config session-messages on");
		expect(machineErrorText(viMachines, limit, "")).toContain("hơn 100 tin");
		expect(viMachines.detail.auditActions.session_message).toBe("tin giữa phiên:");
	});
});
