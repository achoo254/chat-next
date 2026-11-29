// The chat inbox level the client keeps (Dialog.inbox_level, its update
// dialog_inbox_level) and the "Xếp hộp thư bằng AI" switch of the Advisor
// profile.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import { systemTimers } from "@achoo254/chat-platform";
import { AdvisorProfileSchema } from "@achoo254/chat-proto/advisor";
import { ChatType, DialogSchema, InboxLevel } from "@achoo254/chat-proto/chats";
import { UpdateSchema } from "@achoo254/chat-proto/updates";
import { EventBus } from "../src/events/bus.ts";
import { toAdvisorProfile, toDialog, toUpdate } from "../src/protocol/map.ts";
import { migrate } from "../src/repo/migrations.ts";
import { Repository } from "../src/repo/repository.ts";
import { parseAdvisorProfile } from "../src/repo/rows.ts";
import { SyncEngine } from "../src/sync/engine.ts";
import { FakeServer } from "./support/fake-server.ts";
import { MemorySqlFactory } from "./support/node-sql.ts";

beforeEach(() => {
	vi.useFakeTimers({ now: new Date("2026-11-29T09:00:00Z") });
});

afterEach(() => {
	vi.useRealTimers();
});

const big = BigInt;

async function engineOn(server: FakeServer, self: number): Promise<{ engine: SyncEngine; repo: Repository }> {
	const sql = new MemorySqlFactory();
	const driver = await sql.open("engine.sqlite3");
	await migrate(driver);
	const repo = new Repository(driver, new EventBus((cb) => queueMicrotask(cb)));
	const engine = new SyncEngine({ repo, api: server.apiFor(self), timers: systemTimers, selfId: self, onSessionEnded: () => undefined });
	await engine.load();
	return { engine, repo };
}

async function idle(engine: SyncEngine): Promise<void> {
	for (let i = 0; i < 500 && engine.busy; i++) await vi.advanceTimersByTimeAsync(10);
	expect(engine.busy).toBe(false);
}

describe("protocol mapping of the inbox level", () => {
	it("maps inbox_level, its update and the switch", () => {
		expect(toDialog(create(DialogSchema, { chatId: big(7), inboxLevel: InboxLevel.NOW })).inboxLevel).toBe("now");
		expect(toDialog(create(DialogSchema, { chatId: big(7), inboxLevel: InboxLevel.LATER })).inboxLevel).toBe("later");
		expect(toDialog(create(DialogSchema, { chatId: big(7), inboxLevel: InboxLevel.INFO })).inboxLevel).toBe("info");
		expect(toDialog(create(DialogSchema, { chatId: big(7) })).inboxLevel).toBe("none");
		// A level added after this client was built reads as not levelled.
		expect(toDialog(create(DialogSchema, { chatId: big(7), inboxLevel: 9 as InboxLevel })).inboxLevel).toBe("none");
		const update = toUpdate(create(UpdateSchema, { kind: { case: "dialogInboxLevel", value: { chatId: big(3), level: InboxLevel.NOW } } }));
		expect(update.body).toEqual({ kind: "dialog_inbox_level", chatId: 3, level: "now" });
		expect(toAdvisorProfile(create(AdvisorProfileSchema, { inboxTriage: true })).inboxTriage).toBe(true);
		expect(toAdvisorProfile(create(AdvisorProfileSchema, {})).inboxTriage).toBe(false);
	});

	it("reads a stored profile without the switch as off", () => {
		expect(parseAdvisorProfile(JSON.stringify({ name: "", lookId: "owl", tone: "short" })).inboxTriage).toBe(false);
		expect(parseAdvisorProfile(JSON.stringify({ inboxTriage: true })).inboxTriage).toBe(true);
	});
});

describe("the inbox level in the local cache", () => {
	it("takes the level from the snapshot and follows the update", async () => {
		const server = new FakeServer();
		const self = server.addUser("Tôi");
		const lan = server.addUser("Lan");
		const urgent = server.createChat(ChatType.GROUP, "Gấp", [self, lan]);
		const calm = server.createChat(ChatType.GROUP, "Thường", [self, lan]);
		server.sendMessage(lan, urgent, "a");
		server.sendMessage(lan, calm, "b");
		server.setInboxLevel(self, urgent, InboxLevel.NOW);
		const { engine, repo } = await engineOn(server, self);
		engine.requestDifference();
		await idle(engine);
		expect((await repo.dialog(urgent))?.inboxLevel).toBe("now");
		expect((await repo.dialog(calm))?.inboxLevel).toBe("none");

		server.setInboxLevel(self, calm, InboxLevel.LATER);
		server.setInboxLevel(self, urgent, InboxLevel.UNSPECIFIED);
		engine.requestDifference();
		await idle(engine);
		expect((await repo.dialog(calm))?.inboxLevel).toBe("later");
		expect((await repo.dialog(urgent))?.inboxLevel).toBe("none");
		engine.stop();
	});
});
