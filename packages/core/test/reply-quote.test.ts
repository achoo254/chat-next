// Message.reply_quote: a reply to part of a message carries that part through
// the outbox to the server, and the local cache keeps it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import { ChatType } from "@achoo254/chat-proto/chats";
import { MessageSchema } from "@achoo254/chat-proto/messages";
import { EventBus } from "../src/events/bus.ts";
import { parseOperation } from "../src/outbox/outbox.ts";
import { toMessage } from "../src/protocol/map.ts";
import { recallMessages } from "../src/purge/index.ts";
import { migrate } from "../src/repo/migrations.ts";
import { Repository } from "../src/repo/repository.ts";
import { putMessage, WriteBatch } from "../src/repo/writes.ts";
import { FakeServer } from "./support/fake-server.ts";
import { dbName, settle, startTestApp } from "./support/harness.ts";
import { MemorySqlFactory } from "./support/node-sql.ts";

beforeEach(() => {
	vi.useFakeTimers({ now: new Date("2026-12-25T09:00:00Z") });
});

afterEach(() => {
	vi.useRealTimers();
});

const quote = { text: "nhóm phát triển", offset: 45 };

describe("a reply to part of a message", () => {
	it("keeps the quoted part in the local cache until the reply is recalled", async () => {
		const reply = toMessage(create(MessageSchema, { chatId: 4n, seq: 9n, fromId: 2n, text: "đúng", replyToSeq: 3n, replyQuote: quote }));
		expect(reply.replyQuote).toEqual(quote);
		expect(toMessage(create(MessageSchema, { chatId: 4n, seq: 9n, replyToSeq: 3n })).replyQuote).toBeUndefined();

		const driver = await new MemorySqlFactory().open("quote.sqlite3");
		await migrate(driver);
		const repo = new Repository(driver, new EventBus((cb) => queueMicrotask(cb)));
		const put = new WriteBatch();
		putMessage(put, reply);
		await repo.commit(put);
		expect((await repo.message(4, 9))?.replyQuote).toEqual(quote);
		const recall = new WriteBatch();
		recallMessages(recall, 4, [9], 1);
		await repo.commit(recall);
		expect((await repo.message(4, 9))?.replyQuote).toBeUndefined();
	});

	it("reads the quote of a queued send back, and rows queued without one", () => {
		const base = { text: "đúng", entities: [], replyToSeq: 3, date: 1 };
		expect(parseOperation("send", JSON.stringify({ ...base, replyQuote: quote }))).toMatchObject({ replyToSeq: 3, replyQuote: quote });
		expect(parseOperation("send", JSON.stringify(base))).not.toHaveProperty("replyQuote");
	});

	it("fetches again a reply that a build without quotes stored", async () => {
		const server = new FakeServer();
		const self = server.addUser("Đạt");
		const chat = server.createChat(ChatType.GROUP, "Nhóm thử", [self]);
		const { seq } = server.sendMessage(self, chat, "Anh nhận được tin thử rồi nhé.");
		const part = { text: "tin thử", offset: 14 };
		const reply = server.sendMessage(self, chat, "Thử trả lời một đoạn", 0, { replyToSeq: BigInt(seq), replyQuote: part }).seq;
		const sql = new MemorySqlFactory();
		const { core } = await startTestApp(server, self, sql);
		await settle(core);
		await core.history(chat);
		await core.close();

		// What the older build left behind: the reply without its quote, and its schema version.
		sql.db(dbName(self)).exec("UPDATE messages SET reply_quote = NULL; PRAGMA user_version = 23");
		const again = await startTestApp(server, self, sql, { userIdHint: self });
		await settle(again.core);
		expect((await again.core.history(chat)).messages.find((m) => m.seq === reply)?.replyQuote).toEqual(part);
		await again.core.close();
	});
});
