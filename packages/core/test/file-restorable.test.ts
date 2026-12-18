// A synced Telegram message whose file the server dropped after 7 days carries
// Message.file_restorable: the client keeps the flag in its cache, so the
// message offers to fetch the file again, and loses it with the file's return.
import { describe, expect, it } from "vitest";
import { create } from "@bufbuild/protobuf";
import { MessageSchema } from "@achoo254/chat-proto/messages";
import { EventBus } from "../src/events/bus.ts";
import { toMessage } from "../src/protocol/map.ts";
import { migrate } from "../src/repo/migrations.ts";
import { Repository } from "../src/repo/repository.ts";
import { putMessage, WriteBatch } from "../src/repo/writes.ts";
import { MemorySqlFactory } from "./support/node-sql.ts";

describe("a message whose synced file can be fetched again", () => {
	it("maps file_restorable and keeps it in the local cache until the file is back", async () => {
		const expired = toMessage(create(MessageSchema, { chatId: 4n, seq: 9n, fromId: 2n, text: "[Ảnh]\nảnh cũ", fileRestorable: true, editVersion: 1 }));
		expect(expired.fileRestorable).toBe(true);
		expect(toMessage(create(MessageSchema, { chatId: 4n, seq: 9n })).fileRestorable).toBeUndefined();

		const driver = await new MemorySqlFactory().open("restorable.sqlite3");
		await migrate(driver);
		const repo = new Repository(driver, new EventBus((cb) => queueMicrotask(cb)));
		const put = async (message: typeof expired): Promise<void> => {
			const w = new WriteBatch();
			putMessage(w, message);
			await repo.commit(w);
		};
		await put(expired);
		expect((await repo.message(4, 9))?.fileRestorable).toBe(true);
		await put(toMessage(create(MessageSchema, { chatId: 4n, seq: 9n, fromId: 2n, text: "ảnh cũ", editVersion: 2 })));
		expect((await repo.message(4, 9))?.fileRestorable).toBeUndefined();
	});
});
