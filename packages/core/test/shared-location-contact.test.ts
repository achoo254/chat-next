import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import { LocationSchema, MessageSchema, SharedContactSchema } from "@achoo254/chat-proto/messages";
import { MediaKind, MediaRefSchema } from "@achoo254/chat-proto/media";
import { ChatType } from "@achoo254/chat-proto/chats";
import { toMessage } from "../src/protocol/map.ts";
import { putMessage, WriteBatch } from "../src/repo/writes.ts";
import { rowToMessage } from "../src/repo/rows.ts";
import { recallMessages } from "../src/purge/index.ts";
import { FakeServer } from "./support/fake-server.ts";
import { dbName, settle, startTestApp } from "./support/harness.ts";
import { MemorySqlFactory } from "./support/node-sql.ts";

beforeEach(() => {
	vi.useFakeTimers({ now: new Date("2026-11-28T09:00:00Z") });
});

afterEach(() => {
	vi.useRealTimers();
});

const big = BigInt;
const venue = { latitude: 21.0285, longitude: 105.8542, title: "Hồ Gươm", address: "Hoàn Kiếm, Hà Nội" };
const contact = { name: "Lan Nguyễn", phone: "+84 912 345 678" };

describe("shared places and contacts", () => {
	it("maps the place or contact a message shares", () => {
		const place = toMessage(create(MessageSchema, { chatId: big(5), seq: big(2), location: create(LocationSchema, venue) }));
		expect(place.location).toEqual(venue);
		expect(place.contact).toBeUndefined();
		const card = toMessage(create(MessageSchema, { chatId: big(5), seq: big(3), contact: create(SharedContactSchema, contact) }));
		expect(card.contact).toEqual(contact);
		expect(toMessage(create(MessageSchema, { chatId: big(5), seq: big(4), text: "hi" })).location).toBeUndefined();
	});

	it("carries a contact card's picture through the wire and the local database", async () => {
		const photo = create(MediaRefSchema, { fileId: "f-avatar", kind: MediaKind.PHOTO, mimeType: "image/jpeg", size: big(2048), width: 120, height: 120 });
		const card = toMessage(create(MessageSchema, { chatId: big(5), seq: big(3), contact: create(SharedContactSchema, { ...contact, photo }) }));
		expect(card.contact?.name).toBe(contact.name);
		expect(card.contact?.photo?.fileId).toBe("f-avatar");

		const server = new FakeServer();
		const self = server.addUser("Tôi");
		const a = server.addUser("An");
		const chat = server.createChat(ChatType.GROUP, "Nhóm", [self, a]);
		const sql = new MemorySqlFactory();
		const { core } = await startTestApp(server, self, sql);
		await settle(core);
		const seq = server.sendMessage(a, chat, "").seq;
		await settle(core);
		const stored = server.expectedMessages(chat, self).find((m) => m.seq === seq);
		if (stored === undefined || card.contact === undefined) throw new Error("message missing");
		const db = sql.db(dbName(self));
		const batch = new WriteBatch();
		putMessage(batch, { ...stored, contact: card.contact });
		for (const statement of batch.statements) db.prepare(statement.sql).run(...(statement.params ?? []));
		const row = db.prepare("SELECT * FROM messages WHERE chat_id = ? AND seq = ?").get(chat, seq);
		if (row === undefined) throw new Error("row missing");
		const values = Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : v]));
		expect(rowToMessage(values).contact).toEqual(card.contact);
		await core.close();
	});

	it("keeps them in the local database", async () => {
		const server = new FakeServer();
		const self = server.addUser("Tôi");
		const a = server.addUser("An");
		const chat = server.createChat(ChatType.GROUP, "Nhóm", [self, a]);
		const sql = new MemorySqlFactory();
		const { core } = await startTestApp(server, self, sql);
		await settle(core);
		const seq = server.sendMessage(a, chat, "").seq;
		await settle(core);
		const stored = server.expectedMessages(chat, self).find((m) => m.seq === seq);
		if (stored === undefined) throw new Error("message missing");
		const db = sql.db(dbName(self));
		const batch = new WriteBatch();
		putMessage(batch, { ...stored, location: venue, contact });
		for (const statement of batch.statements) db.prepare(statement.sql).run(...(statement.params ?? []));

		const row = db.prepare("SELECT * FROM messages WHERE chat_id = ? AND seq = ?").get(chat, seq);
		if (row === undefined) throw new Error("row missing");
		const values = Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : v]));
		const back = rowToMessage(values);
		expect(back.location).toEqual(venue);
		expect(back.contact).toEqual(contact);

		// A recalled message keeps neither the place nor the number on the device.
		const recall = new WriteBatch();
		recallMessages(recall, chat, [seq], self);
		for (const statement of recall.statements) db.prepare(statement.sql).run(...(statement.params ?? []));
		const gone = db.prepare("SELECT location, contact FROM messages WHERE chat_id = ? AND seq = ?").get(chat, seq);
		expect(gone).toEqual({ location: null, contact: null });
		await core.close();
	});
});
