// What the tests of a chat's AI instructions share: a Telegram (or Zalo)
// chat with a question in it, a machine with Claude signed in, and a
// ReplyAssistantService whose chat settings the test reads and changes.
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type ConnectRouter } from "@connectrpc/connect";
import type { EventBus } from "@achoo254/chat-core";
import { ChatType } from "@achoo254/chat-proto/chats";
import { ChatAiSettingsSchema, ReplyAssistantService, type ChatAiSettings } from "@achoo254/chat-proto/reply_assistant";
import { LoginState } from "@achoo254/chat-proto/remote/remote";
import type { KeyPair } from "@achoo254/chat-remote-protocol";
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

/** A machine with Claude signed in. Replaces window.WebSocket. */
export async function workMachine(device: KeyPair) {
	const machine = await FakeMachine.create();
	machine.trusted = [device.publicKey];
	machine.handler = (frame) => {
		const b = frame.body;
		if (b.case === "machineInfoRequest") return [{ case: "machineInfo", value: { name: "PC", os: "win32", agentVersion: "3.75.0", maxSessions: 3, providers: [{ id: "claude", name: "Claude Code", loginState: LoginState.OK }] } }];
		return defaultAnswer(frame);
	};
	window.WebSocket = function (url: string) {
		return machine.factory(url);
	} as unknown as typeof WebSocket;
	const machines = new FakeMachines();
	machines.add({ name: "PC", tunnelUrl: `wss://m-1.tunnel.${brand.domain}`, lastSeenAt: BigInt(Math.floor(Date.now() / 1000)), publicKey: machine.keys.publicKey, agentVersion: "3.46.0" });
	return { machine, machines };
}

/** The server's side: the chats' AI settings. */
export class ReplyServer {
	chatSettings = new Map<number, ChatAiSettings>();
	readonly saved: ChatAiSettings[] = [];
	/** GetChatAiSettings fails. */
	settingsDown = false;

	routes(router: ConnectRouter): void {
		router.service(ReplyAssistantService, {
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
			listChatAiSettings: () => ({ settings: [...this.chatSettings.values()].filter((s) => s.instructions !== "") }),
			listContactProfiles: () => ({ profiles: [] }),
		});
	}
}

export function setup(app: "telegram" | "zalo") {
	const fixture = new ChatFixture();
	const nam = fixture.addUser("Nam TG");
	const chatId = fixture.createChat(ChatType.PRIVATE, "", [fixture.selfId, nam], { externalApp: app });
	fixture.send(nam, chatId, QUESTION);
	return { fixture, nam, chatId, reply: new ReplyServer() };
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
