// The reply assistant in a Telegram chat's AI box: opening the chat asks the
// machine with the work credentials for one analysis when something waits
// (never for a Zalo chat), who asks shows from the profile, a draft goes into
// the composer replying to the message it answers, and sending it after an
// edit records the outcome with how much changed.
import { create } from "@bufbuild/protobuf";
import type { ConnectRouter } from "@connectrpc/connect";
import { ChatType } from "@achoo254/chat-proto/chats";
import { ChatAnalysisSchema, ContactApp, ContactProfileSchema, ContactRole, DraftOutcome, ReplyAssistantService, type RecordDraftOutcomeRequest } from "@achoo254/chat-proto/reply_assistant";
import { ChatAnalyzeStatus, LoginState, type ChatAnalyze } from "@achoo254/chat-proto/remote/remote";
import { generateKeyPair, type KeyPair, type ReplyAnalysisJson } from "@achoo254/chat-remote-protocol";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/app.tsx";
import { MemorySqlFactory } from "../../../../packages/core/test/support/node-sql.ts";
import { defaultAnswer, FakeMachine } from "../machines/fake-machine.ts";
import { ChatFixture, fixtureConnector } from "../support/fake-chat.ts";
import { FakeMachines } from "../support/fake-machines.ts";
import { boxValue } from "../support/plain-text-box.ts";
import { routerFetch } from "../support/router-fetch.ts";

const LONG = { timeout: 8000 };
const QUESTION = "Em ơi MR xong chưa?";
const DRAFT = "Dạ em gửi chiều nay ạ";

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

/** A machine with the work credentials and a tunelo that runs reply analyses; it records ChatAnalyze. */
async function workMachine() {
	const machine = await FakeMachine.create();
	machine.trusted = [device.publicKey];
	const analyses: ChatAnalyze[] = [];
	machine.handler = (frame) => {
		const b = frame.body;
		if (b.case === "machineInfoRequest") return [{ case: "machineInfo", value: { name: "PC", os: "win32", agentVersion: "3.43.0", maxSessions: 3, providers: [{ id: "claude", name: "Claude Code", loginState: LoginState.OK }] } }];
		if (b.case === "chatAnalyze") {
			analyses.push(b.value);
			return [{ case: "chatAnalyzeState", value: { chatId: b.value.chatId, state: ChatAnalyzeStatus.RUNNING, model: "sonnet" } }];
		}
		return defaultAnswer(frame);
	};
	window.WebSocket = function (url: string) {
		return machine.factory(url);
	} as unknown as typeof WebSocket;
	const machines = new FakeMachines();
	machines.add({ name: "PC", tunnelUrl: "wss://m-1.tunnel.hoandat.com", lastSeenAt: BigInt(Math.floor(Date.now() / 1000)), publicKey: machine.keys.publicKey, agentVersion: "3.43.0", workCredentials: true });
	return { machine, machines, analyses };
}

function replyService(router: ConnectRouter, nam: number, outcomes: RecordDraftOutcomeRequest[], asked: number[]): void {
	const result: ReplyAnalysisJson = {
		asker: { user_id: String(nam), name: "Nam", role: "boss" },
		intent: { need: "Hỏi tiến độ MR", subtext: "Cần trước 5 giờ" },
		context: { summary: "Hôm qua đã hứa gửi" },
		facts: [{ text: "MR !12 đã merge", source: "gitlab", ref: "MR !12" }],
		missing_sources: ["KPI"],
		drafts: [{ text: DRAFT, tone: "ngắn gọn" }, { text: "Dạ MR đã duyệt rồi anh", tone: "chi tiết" }],
		reply_to_seq: 1,
		open_items: [],
	};
	router.service(ReplyAssistantService, {
		getChatAnalysis: (req) => {
			asked.push(Number(req.chatId));
			return {
				analysis: create(ChatAnalysisSchema, { id: 5n, chatId: req.chatId, throughSeq: 1n, model: "sonnet", resultJson: JSON.stringify(result), createdAt: BigInt(Math.floor(Date.now() / 1000)) }),
				profiles: [create(ContactProfileSchema, { userId: BigInt(nam), app: ContactApp.TELEGRAM, displayName: "Anh Nam", role: ContactRole.BOSS, department: "Kỹ thuật" })],
				pending: true,
				pendingSeqs: [1n],
				runsLeft: 59,
				opusRunsLeft: 15,
			};
		},
		listContactProfiles: () => ({ profiles: [] }),
		recordDraftOutcome: (req) => {
			outcomes.push(req);
			return {};
		},
	});
}

function setup(app: "telegram" | "zalo") {
	const fixture = new ChatFixture();
	const nam = fixture.addUser("Nam TG");
	const chatId = fixture.createChat(ChatType.PRIVATE, "", [fixture.selfId, nam], { externalApp: app });
	fixture.send(nam, chatId, QUESTION);
	return { fixture, nam, chatId };
}

function renderWith(fixture: ChatFixture, routes: (router: ConnectRouter) => void, path: string) {
	window.history.replaceState(null, "", path);
	const sql = new MemorySqlFactory();
	const rpcFetch = routerFetch((router) => {
		fixture.routes(router);
		routes(router);
	});
	return render(<App rpcFetch={rpcFetch} messagingConnector={fixtureConnector(fixture, async () => sql)} />);
}

describe("the reply assistant", () => {
	it("asks once on opening, shows who asks from the profile, and records a draft sent after an edit", async () => {
		const { fixture, nam, chatId } = setup("telegram");
		const { machine, machines, analyses } = await workMachine();
		const outcomes: RecordDraftOutcomeRequest[] = [];
		renderWith(fixture, (router) => {
			machines.routes(router);
			replyService(router, nam, outcomes, []);
		}, `/c/${chatId}`);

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

	it("never asks for a Zalo chat", async () => {
		const { fixture, nam, chatId } = setup("zalo");
		const { machines, analyses } = await workMachine();
		const asked: number[] = [];
		renderWith(fixture, (router) => {
			machines.routes(router);
			replyService(router, nam, [], asked);
		}, `/c/${chatId}`);

		await screen.findByRole("log", { name: "Tin nhắn" }, LONG);
		await screen.findByRole("complementary", { name: /^AI/ }, LONG);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(screen.queryByRole("region", { name: "Trợ lý trả lời" })).toBeNull();
		expect(asked).toEqual([]);
		expect(analyses).toEqual([]);
	});
});
