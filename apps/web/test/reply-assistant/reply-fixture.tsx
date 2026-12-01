// What the reply assistant's tests share: a Telegram (or Zalo) chat with a
// question in it, a machine with a tunelo that runs reply analyses and records
// what it is asked, and a ReplyAssistantService whose stored analysis the test
// changes.
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type ConnectRouter } from "@connectrpc/connect";
import type { EventBus } from "@achoo254/chat-core";
import { ChatType } from "@achoo254/chat-proto/chats";
import { ChatAnalysisSchema, ContactApp, DraftOutcome, ContactProfileSchema, ContactRole, ChatAiSettingsSchema, ReplyAssistantService, ReplyModel, ReplySettingsSchema, ReplyTrigger, type ChatAiSettings, type ContactProfile, type RecordDraftOutcomeRequest, type UpsertContactProfileRequest } from "@achoo254/chat-proto/reply_assistant";
import { ChatAnalyzeStatus, LoginState, type ChatAnalyze } from "@achoo254/chat-proto/remote/remote";
import type { KeyPair, ReplyAnalysisJson } from "@achoo254/chat-remote-protocol";
import { render } from "@testing-library/react";
import { App } from "../../src/app.tsx";
import { brand } from "../../src/brand.ts";
import { MemorySqlFactory } from "../../../../packages/core/test/support/node-sql.ts";
import { defaultAnswer, FakeMachine } from "../machines/fake-machine.ts";
import { ChatFixture, fixtureConnector } from "../support/fake-chat.ts";
import { FakeMachines } from "../support/fake-machines.ts";
import { routerFetch } from "../support/router-fetch.ts";

export const LONG = { timeout: 8000 };
export const QUESTION = "Em ơi MR xong chưa?";
export const DRAFT = "Dạ em gửi chiều nay ạ";
export const OTHER_DRAFT = "Anh xem giúp MR đã duyệt rồi nhé";

/** A machine whose tunelo runs reply analyses; it records ChatAnalyze. Replaces window.WebSocket. */
export async function workMachine(device: KeyPair) {
	const machine = await FakeMachine.create();
	machine.trusted = [device.publicKey];
	const analyses: ChatAnalyze[] = [];
	machine.handler = (frame) => {
		const b = frame.body;
		if (b.case === "machineInfoRequest") return [{ case: "machineInfo", value: { name: "PC", os: "win32", agentVersion: "3.46.0", maxSessions: 3, providers: [{ id: "claude", name: "Claude Code", loginState: LoginState.OK }] } }];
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
	machines.add({ name: "PC", tunnelUrl: `wss://m-1.tunnel.${brand.domain}`, lastSeenAt: BigInt(Math.floor(Date.now() / 1000)), publicKey: machine.keys.publicKey, agentVersion: "3.46.0" });
	return { machine, machines, analyses };
}

/** The server's side of the reply assistant. */
export class ReplyServer {
	analysisId = 5n;
	/** What the asker needs, as the stored analysis says. */
	need = "Hỏi tiến độ MR";
	draft = DRAFT;
	pending = true;
	/** The messages that wait, and who sent the newest (0: a server that does not say). */
	pendingSeqs = [1n];
	pendingFrom = 0;
	/** People whose summary AI leaves alone, with their names in the contacts. */
	withheld: readonly { id: number; name: string }[] = [];
	/** What the analyses did not all read, and whether the owner wrote since. */
	unread: { count: number; firstDate: bigint; lastDate: bigint } | undefined = undefined;
	ownerWroteSince = false;
	/** The drafts the user sent, by index, as the server keeps them. */
	sentDrafts = new Map<number, DraftOutcome>();
	/** Reading the analysis waits for this. */
	read: Promise<void> = Promise.resolve();
	/** The person the analysis names (0: none). */
	asker: number;
	askerName = "Nam";
	/** When the chat's analysis runs, as the server works it out. */
	trigger = ReplyTrigger.OPEN;
	/** The settings as the server keeps them, and the calls that changed them. */
	settings = create(ReplySettingsSchema, { dailyCap: 60, opusCap: 15, privateTrigger: ReplyTrigger.OPEN, groupTrigger: ReplyTrigger.OPEN, model: ReplyModel.AUTO });
	chatSettings = new Map<number, ChatAiSettings>();
	readonly saved: ChatAiSettings[] = [];
	/** GetChatAiSettings fails. */
	settingsDown = false;
	runsLeft = 59;
	opusRunsLeft = 15;
	inContacts = true;
	/** The stored profiles, as listed. */
	listed: Promise<ContactProfile[]> = Promise.resolve([]);
	/** Saving a profile answers with this. */
	upserted: (req: UpsertContactProfileRequest) => ContactProfile = () => {
		throw new ConnectError("not expected", Code.Internal);
	};
	/** GetChatAnalysis fails. */
	down = false;
	/** What the stored analysis asks of a repository's AI, if anything. */
	repoPrompt: ReplyAnalysisJson["repo_prompt"] = undefined;
	/** What the owner pasted back for the stored analysis, if anything. */
	pastedContext: string | undefined = undefined;
	/** Chats asked for, in order. */
	readonly asked: number[] = [];
	readonly outcomes: RecordDraftOutcomeRequest[] = [];

	constructor(private readonly nam: number) {
		this.asker = nam;
	}

	routes(router: ConnectRouter): void {
		router.service(ReplyAssistantService, {
			getChatAnalysis: async (req) => {
				this.asked.push(Number(req.chatId));
				const pendingSeqs = this.pending ? this.pendingSeqs : [];
				const newestPendingFromId = this.pending ? BigInt(this.pendingFrom) : 0n;
				await this.read;
				if (this.down) throw new ConnectError("down", Code.Unavailable);
				const result: ReplyAnalysisJson = {
					asker: { user_id: this.asker === 0 ? undefined : String(this.asker), name: this.askerName, role: "boss", projects: ["Dự án của Nam"], summary: "Sếp của nhóm" },
					intent: { need: this.need, subtext: "Cần trước 5 giờ" },
					context: { summary: "Hôm qua đã hứa gửi" },
					facts: [{ text: "MR !12 đã merge", source: "gitlab", ref: "MR !12" }],
					missing_sources: ["KPI"],
					drafts: [{ text: this.draft, tone: "ngắn gọn" }, { text: OTHER_DRAFT, tone: "chi tiết" }],
					reply_to_seq: 1,
					open_items: [],
					repo_prompt: this.repoPrompt,
					pasted_context: this.pastedContext,
				};
				return {
					// Every analysis read as far: only its id tells them apart.
					analysis: create(ChatAnalysisSchema, { id: this.analysisId, chatId: req.chatId, throughSeq: 1n, model: "sonnet", resultJson: JSON.stringify(result), createdAt: BigInt(Math.floor(Date.now() / 1000)) }),
					profiles: [
						...(this.inContacts ? [create(ContactProfileSchema, { userId: BigInt(this.nam), app: ContactApp.TELEGRAM, displayName: "Anh Nam", role: ContactRole.BOSS, department: "Kỹ thuật" })] : []),
						...this.withheld.map((p) => create(ContactProfileSchema, { userId: BigInt(p.id), app: ContactApp.TELEGRAM, displayName: p.name, role: ContactRole.COLLEAGUE })),
					],
					pending: pendingSeqs.length > 0,
					pendingSeqs,
					newestPendingFromId,
					withheldSummaryUserIds: this.withheld.map((p) => BigInt(p.id)),
					unread: this.unread,
					ownerWroteSince: this.ownerWroteSince,
					sentDrafts: [...this.sentDrafts].map(([draftIndex, outcome]) => ({ draftIndex, outcome })),
					runsLeft: this.runsLeft,
					opusRunsLeft: this.opusRunsLeft,
					trigger: this.trigger,
				};
			},
			getReplySettings: () => ({ settings: this.settings, runsToday: 3, opusRunsToday: 1 }),
			setReplySettings: (req) => {
				if (req.settings !== undefined) this.settings = req.settings;
				return { settings: this.settings };
			},
			getChatAiSettings: (req) => {
				if (this.settingsDown) throw new ConnectError("down", Code.Unavailable);
				return { settings: this.chatSettings.get(Number(req.chatId)) ?? create(ChatAiSettingsSchema, { chatId: req.chatId }) };
			},
			setChatAiSettings: (req) => {
				if (req.settings !== undefined) {
					this.saved.push(req.settings);
					this.chatSettings.set(Number(req.settings.chatId), req.settings);
				}
				return { settings: req.settings };
			},
			listChatAiSettings: () => ({ settings: [...this.chatSettings.values()] }),
			listContactProfiles: async () => ({ profiles: await this.listed }),
			upsertContactProfile: (req) => ({ profile: this.upserted(req) }),
			recordDraftOutcome: (req) => {
				this.outcomes.push(req);
				return {};
			},
		});
	}
}

export function setup(app: "telegram" | "zalo") {
	const fixture = new ChatFixture();
	const nam = fixture.addUser("Nam TG");
	const chatId = fixture.createChat(ChatType.PRIVATE, "", [fixture.selfId, nam], { externalApp: app });
	fixture.send(nam, chatId, QUESTION);
	return { fixture, nam, chatId, reply: new ReplyServer(nam) };
}

/** Renders the app; `events()` is the change hints of its session. */
export function renderReply(fixture: ChatFixture, machines: FakeMachines, reply: ReplyServer, path: string) {
	window.history.replaceState(null, "", path);
	const sql = new MemorySqlFactory();
	const rpcFetch = routerFetch((router) => {
		fixture.routes(router);
		machines.routes(router);
		reply.routes(router);
	});
	const connect = fixtureConnector(fixture, async () => sql);
	let bus: EventBus | null = null;
	render(
		<App
			rpcFetch={rpcFetch}
			messagingConnector={async (options) => {
				const client = await connect(options);
				bus = client.source.events;
				return client;
			}}
		/>,
	);
	return {
		events: (): EventBus => {
			if (bus === null) throw new Error("the app has not started");
			return bus;
		},
	};
}
