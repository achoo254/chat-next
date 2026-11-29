// Sorting the inbox: with the machine named by the server and an Advisor key,
// the Telegram and Zalo chats with new messages of other people are weighed
// by Jev (a fake fetch here, never the real service) once their messages
// gathered, and the level goes to the server. It hears Chat through the chat
// inbox's one list_chats a tick; it never sends a chat hidden from AI, a
// muted chat, a chat of another app, or anyone's name or a secret.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, test } from "vitest";
import { ChatInbox, type ChatInboxOptions, type InboxThreads } from "../../src/chat-inbox/chat-inbox.ts";
import { InboxStore } from "../../src/chat-inbox/inbox-store.ts";
import { InboxTriage, type InboxTriageDeps, TRIAGE_JEV_PER_MINUTE, withRoles } from "../../src/chat-inbox/inbox-triage.ts";
import { MachineApiError } from "../../src/machine-api.ts";
import { tempDir } from "../harness.ts";

const SELF = 1;
const LAN = 22;
const MINH = 23;
const KEY = "ts_live_0123456789abcdefABCDEF0123456789abcdef";
/** A secret the guard recognises by its shape (a GitHub token). */
const SECRET = "ghp_0123456789abcdefghijABCDEFGHIJ012345"; // secret-approved: fake fixture
const GATHER = 30_000;

/** `date` in Unix seconds, as Chat writes it (an old fixed date when unset). */
type Msg = { seq: number; from_id: number; text: string; date?: number; topic_id?: number; action?: Record<string, unknown>; media?: { kind: string; file_name?: string } };
const OLD_DATE = 1764000000;
/**
 * `forum`: read per topic, as Chat keeps it: `topics` holds the user's read
 * position of each topic, `read` stays the chat-wide one, and the dialog's
 * unread_count is the topics with a message of others above their position.
 */
type ChatSpec = { app: string; type: string; muteUntil?: number; hidden?: boolean; level?: string; read?: number; mentions?: number; forum?: boolean; topics?: Record<number, number> };

/** A dialog's unread_count as Chat computes it. */
function unreadOf(spec: ChatSpec, messages: readonly Msg[]): number {
	const others = messages.filter((m) => m.from_id !== SELF && !m.action);
	if (!spec.forum) return others.filter((m) => m.seq > (spec.read ?? 0)).length;
	const topics = new Set(others.filter((m) => m.seq > (spec.topics?.[m.topic_id ?? 0] ?? 0)).map((m) => m.topic_id ?? 0));
	return topics.size;
}

/** Chat's MCP as the inbox calls it: protojson answers with proto names. */
function fakeChat() {
	const chats = new Map<number, { spec: ChatSpec; messages: Msg[] }>();
	const refused = new Set<number>();
	const calls: { tool: string; args: Record<string, unknown> }[] = [];
	const answer = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
	const call: ChatInboxOptions["callChat"] = async (tool, args) => {
		calls.push({ tool, args });
		if (tool === "get_me") return answer({ user: { id: String(SELF), name: "Đạt Trần", username: "dat" } });
		if (tool === "list_chats") {
			// A chat hidden from AI is listed here with its flag, so the triage is seen to skip it itself.
			const list = [...chats];
			return answer({
				dialogs: list.map(([id, c]) => ({
					chat_id: String(id),
					top_seq: String(c.messages.at(-1)?.seq ?? 0),
					read_inbox_max_seq: String(c.spec.read ?? 0),
					unread_count: unreadOf(c.spec, c.messages),
					...(c.spec.muteUntil ? { mute_until: String(c.spec.muteUntil) } : {}),
					...(c.spec.hidden ? { hidden_from_ai: true } : {}),
					...(c.spec.level ? { inbox_level: c.spec.level } : {}),
					...(c.spec.mentions ? { unread_mentions_count: c.spec.mentions } : {}),
				})),
				chats: list.map(([id, c]) => ({
					id: String(id),
					type: c.spec.type,
					title: `Nhóm của Lan ${id}`,
					...(c.spec.app ? { external_app: c.spec.app } : {}),
					...(c.spec.forum ? { forum: true } : {}),
				})),
				messages: list.flatMap(([id, c]) => {
					const top = c.messages.at(-1);
					return top ? [{ chat_id: String(id), seq: String(top.seq), from_id: String(top.from_id), date: String(top.date ?? OLD_DATE) }] : [];
				}),
			});
		}
		const id = Number(args.chat_id);
		if (refused.has(id)) return { isError: true, content: [{ type: "text", text: "chat_hidden_from_ai: the user hid this chat from AI" }] };
		const all = chats.get(id)?.messages ?? [];
		if (tool === "get_forum_topics") {
			const spec = chats.get(id)?.spec;
			if (!spec?.forum) return { isError: true, content: [{ type: "text", text: "invalid_argument: this chat has no topics" }] };
			const ids = new Set([...Object.keys(spec.topics ?? {}).map(Number), ...all.map((m) => m.topic_id ?? 0)]);
			return answer({ topics: [...ids].map((t) => ({ chat_id: String(id), id: String(t), read_inbox_max_seq: String(spec.topics?.[t] ?? 0) })) });
		}
		const limit = Number(args.limit ?? 50);
		return answer({
			messages: all.slice(-limit).reverse().map((m) => ({ ...m, seq: String(m.seq), from_id: String(m.from_id), date: String(m.date ?? OLD_DATE) })),
			users: [
				{ id: String(SELF), name: "Đạt Trần", username: "dat" },
				{ id: String(LAN), name: "Lan Anh", username: "lananh" },
				{ id: String(MINH), name: "Minh" },
			],
		});
	};
	const add = (id: number, spec: ChatSpec) => chats.set(id, { spec, messages: [] });
	const post = (id: number, from: number, text: string, extra: Partial<Msg> = {}) => {
		const c = chats.get(id);
		if (!c) throw new Error("no chat");
		c.messages.push({ seq: (c.messages.at(-1)?.seq ?? 0) + 1, from_id: from, text, ...extra });
	};
	const count = (tool: string) => calls.filter((c) => c.tool === tool).length;
	return { chats, refused, calls, call, add, post, count };
}

function answering(choice: string, p: number) {
	const bodies: string[] = [];
	const keys: string[] = [];
	const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
		bodies.push(String(init?.body ?? ""));
		keys.push(new Headers(init?.headers).get("authorization") ?? "");
		const probabilities = { o1: 0, o2: 0, o3: 0, [choice]: p };
		return new Response(JSON.stringify({ answers: { q: { type: "choice", choice, probabilities, confidence: p } } }), { status: 200 });
	}) as typeof globalThis.fetch;
	return { fetch, bodies, keys };
}

const noThreads: InboxThreads = { list: () => [], send: async () => undefined, create: async () => Promise.reject(new Error("no session")), onStatus: () => () => undefined };

const stops: (() => void)[] = [];
afterEach(() => {
	for (const stop of stops.splice(0)) stop();
});

function setup(over: Partial<InboxTriageDeps> = {}, jev = answering("o1", 0.9)) {
	const chat = fakeChat();
	let clock = 1_800_000_000_000;
	const sent: { chatId: number; level: string; probability: number }[] = [];
	const logs: string[] = [];
	/** `since`: when the owner turned sorting on (Unix ms), as the heartbeat says; 0 as an older server. */
	const state = { enabled: true, since: 0 };
	const triage = new InboxTriage({
		enabled: () => state.enabled,
		since: () => state.since,
		key: async () => KEY,
		isSensitive: () => false,
		submit: async (body) => {
			sent.push(body);
			return true;
		},
		log: (line) => logs.push(line),
		jev: { fetch: jev.fetch },
		now: () => clock,
		...over,
	});
	const inbox = new ChatInbox({
		store: new InboxStore(tempDir("inbox-triage-")),
		callChat: chat.call,
		account: () => "https://auth.example dat",
		threads: noThreads,
		provider: async () => "fake",
		now: () => clock,
		timing: { pollMs: 3_600_000 },
		listener: triage,
	});
	inbox.start();
	stops.push(() => inbox.stop(), () => triage.stop());
	const advance = (ms: number) => {
		clock += ms;
	};
	/** One tick, then every question it led to answered (Jev is asked off the tick). */
	const tick = async () => {
		await inbox.tick();
		await triage.idle();
	};
	/** The clock now, in Unix seconds (a message's date). */
	const seconds = () => Math.floor(clock / 1000);
	return { chat, triage, inbox, sent, logs, jev, state, advance, seconds, tick };
}

describe("withRoles", () => {
	test("replaces whole names only, longer ones first, in any case", () => {
		const names = [
			{ name: "Lan", role: "người khác" },
			{ name: "Lan Anh", role: "người gửi" },
			{ name: "@dat", role: "bạn" },
		];
		expect(withRoles("lan anh nhờ @dat xem, Lan nói Landmark", names)).toBe("người gửi nhờ bạn xem, người khác nói Landmark");
	});
});

describe("inbox triage", () => {
	test("weighs a Telegram chat once its new messages gathered, and sends no name, title or secret to Jev", async () => {
		const { chat, sent, jev, advance, tick } = setup();
		chat.add(5, { app: "telegram", type: "CHAT_TYPE_GROUP", mentions: 1 });
		chat.post(5, LAN, "tin cũ trước khi máy chạy");
		await tick();
		// What was there before is never weighed, and a message the user read never goes out.
		expect(jev.bodies).toEqual([]);
		const five = chat.chats.get(5);
		if (five) five.spec.read = 1;

		chat.post(5, MINH, "Minh hỏi: Lan Anh ơi, Đạt Trần có ở đó không?");
		chat.post(5, LAN, `@dat anh duyệt giúp em hợp đồng trước 5 giờ nhé, mật khẩu là ${SECRET}`);
		chat.post(5, LAN, `Gấp lắm anh ${"ạ ".repeat(400)}`);
		await tick();
		expect(jev.bodies).toEqual([]); // still gathering
		advance(GATHER);
		await tick();

		expect(sent).toEqual([{ chatId: 5, level: "now", probability: 0.9 }]);
		expect(jev.keys).toEqual([`Bearer ${KEY}`]);
		const all = jev.bodies.join("\n");
		for (const leak of ["Lan Anh", "lananh", "Minh", "Đạt Trần", "@dat", "Nhóm của Lan", SECRET, "tin cũ"]) expect(all).not.toContain(leak);
		const body = JSON.parse(jev.bodies[0] ?? "{}") as { state: { context: string } };
		const context = JSON.parse(body.state.context) as { app: string; chat: string; mentions_or_replies_you: boolean; messages: { from: string; text: string }[] };
		expect(context).toMatchObject({ app: "telegram", chat: "group", mentions_or_replies_you: true });
		// The message holding the secret is left out; names became roles; each message is cut.
		expect(context.messages.map((m) => m.from)).toEqual(["người khác", "người gửi"]);
		expect(context.messages[0]?.text).toBe("người khác hỏi: người gửi ơi, bạn có ở đó không?");
		expect([...(context.messages[1]?.text ?? "")].length).toBeLessThanOrEqual(300);
		// One list_chats a tick, shared with the inbox; one read for the chat.
		expect(chat.count("list_chats")).toBe(3);
		expect(chat.count("get_me")).toBe(1);
		expect(chat.count("get_messages")).toBe(1);
	});

	test("never sends a chat hidden from AI, muted, of another app, read, answered or at now already", async () => {
		const { chat, sent, jev, advance, logs, tick } = setup();
		chat.add(1, { app: "telegram", type: "CHAT_TYPE_PRIVATE", hidden: true });
		chat.add(2, { app: "zalo", type: "CHAT_TYPE_PRIVATE", muteUntil: 2_000_000_000 });
		chat.add(3, { app: "", type: "CHAT_TYPE_PRIVATE" });
		chat.add(4, { app: "slack", type: "CHAT_TYPE_GROUP" });
		chat.add(6, { app: "telegram", type: "CHAT_TYPE_PRIVATE", level: "INBOX_LEVEL_NOW" });
		chat.add(7, { app: "zalo", type: "CHAT_TYPE_PRIVATE" });
		chat.add(8, { app: "telegram", type: "CHAT_TYPE_PRIVATE" });
		chat.add(9, { app: "zalo", type: "CHAT_TYPE_PRIVATE" });
		for (const id of [1, 2, 3, 4, 6, 7, 8, 9]) chat.post(id, LAN, "chào");
		await tick();
		for (const id of [1, 2, 3, 4, 6, 7, 8, 9]) chat.post(id, LAN, "anh ơi trả lời em với");
		// Read meanwhile; answered by the user; hidden from AI when it is read.
		const seven = chat.chats.get(7);
		if (seven) seven.spec.read = 2;
		chat.post(8, SELF, "ừ anh đây");
		chat.refused.add(9);
		await tick();
		advance(GATHER);
		await tick();
		expect(jev.bodies).toEqual([]);
		expect(sent).toEqual([]);
		// Only the chat refused as hidden was read, and nothing of it went out.
		expect(chat.calls.filter((c) => c.tool === "get_messages").map((c) => c.args.chat_id)).toEqual([9]);
		expect(logs.some((l) => l.includes("hidden from AI"))).toBe(true);
	});

	test("reads nothing while the server does not name the machine or no key is kept", async () => {
		const { chat, inbox, state, sent, tick } = setup();
		state.enabled = false;
		inbox.refresh();
		expect(inbox.polling).toBe(false);
		chat.add(5, { app: "telegram", type: "CHAT_TYPE_PRIVATE" });
		chat.post(5, LAN, "chào");
		await tick();
		expect(chat.calls).toEqual([]);

		state.enabled = true;
		inbox.refresh();
		expect(inbox.polling).toBe(true);
		await tick();
		expect(chat.count("list_chats")).toBe(1);
		expect(sent).toEqual([]);
	});

	test("an unsure pick still goes to the server, which keeps it as later; Jev is asked a bounded number of times a minute", async () => {
		const { chat, sent, jev, advance, tick } = setup({}, answering("o1", 0.4));
		const ids = Array.from({ length: TRIAGE_JEV_PER_MINUTE + 2 }, (_, i) => 100 + i);
		for (const id of ids) chat.add(id, { app: "zalo", type: "CHAT_TYPE_PRIVATE" });
		for (const id of ids) chat.post(id, LAN, "chào");
		await tick();
		for (const id of ids) chat.post(id, LAN, "anh rảnh không?");
		await tick();
		advance(GATHER);
		await tick();
		await tick();
		expect(jev.bodies.length).toBeLessThanOrEqual(TRIAGE_JEV_PER_MINUTE);
		expect(sent[0]).toEqual({ chatId: 100, level: "now", probability: 0.4 });
		advance(60_000);
		await tick();
		expect(jev.bodies).toHaveLength(ids.length);
	});

	test("stops asking for a while when the server says the switch is off", async () => {
		const submit = async (): Promise<boolean> => {
			throw new MachineApiError("failed_precondition", "inbox_triage_off: the owner turned the AI inbox off");
		};
		const { chat, triage, jev, advance, logs, tick } = setup({ submit });
		chat.add(5, { app: "telegram", type: "CHAT_TYPE_PRIVATE" });
		chat.post(5, LAN, "chào");
		await tick();
		chat.post(5, LAN, "anh ơi");
		await tick();
		advance(GATHER);
		await tick();
		expect(jev.bodies).toHaveLength(1);
		expect(triage.active()).toBe(false);
		expect(logs.some((l) => l.includes("inbox_triage_off"))).toBe(true);
	});

	test("weighs nothing whose every new message looks like a secret", async () => {
		const { chat, jev, advance, sent, tick } = setup();
		chat.add(5, { app: "telegram", type: "CHAT_TYPE_PRIVATE" });
		chat.post(5, LAN, "chào");
		await tick();
		const five = chat.chats.get(5);
		if (five) five.spec.read = 1;
		chat.post(5, LAN, `token: ${SECRET}`);
		await tick();
		advance(GATHER);
		await tick();
		expect(jev.bodies).toEqual([]);
		expect(sent).toEqual([]);
	});

	test("forgets what came while it was off: only messages after it is on again are weighed", async () => {
		const { chat, inbox, state, jev, advance, tick } = setup();
		chat.add(5, { app: "telegram", type: "CHAT_TYPE_PRIVATE" });
		chat.post(5, LAN, "chào");
		await tick();
		chat.post(5, LAN, "tin khi máy còn bật");
		await tick();
		state.enabled = false;
		inbox.refresh();
		chat.post(5, LAN, "tin lúc tắt");
		state.enabled = true;
		inbox.refresh();
		advance(GATHER);
		await tick();
		advance(GATHER);
		await tick();
		expect(jev.bodies).toEqual([]);
	});

	test("sends a file as [tệp], never its name", async () => {
		const { chat, jev, advance, tick } = setup();
		chat.add(5, { app: "zalo", type: "CHAT_TYPE_PRIVATE" });
		chat.post(5, LAN, "chào");
		await tick();
		const five = chat.chats.get(5);
		if (five) five.spec.read = 1;
		chat.post(5, LAN, "CV em gửi anh", { media: { kind: "MEDIA_KIND_DOCUMENT", file_name: "CV_Lan_Anh_2026.pdf" } });
		await tick();
		advance(GATHER);
		await tick();
		expect(jev.bodies).toHaveLength(1);
		expect(jev.bodies[0]).toContain("[tệp] CV em gửi anh");
		expect(jev.bodies[0]).not.toContain("CV_Lan");
	});

	test("the chat inbox's tick never waits for Jev", async () => {
		let release: () => void = () => undefined;
		const answered = answering("o2", 0.8);
		const slow = (async (url: string | URL | Request, init?: RequestInit) => {
			await new Promise<void>((r) => {
				release = r;
			});
			return answered.fetch(url, init);
		}) as typeof globalThis.fetch;
		const { chat, inbox, triage, sent, advance } = setup({}, { ...answered, fetch: slow });
		chat.add(5, { app: "telegram", type: "CHAT_TYPE_PRIVATE" });
		chat.post(5, LAN, "chào");
		await inbox.tick();
		chat.post(5, LAN, "anh ơi");
		await inbox.tick();
		advance(GATHER);
		// The tick returns while Jev is still weighing the chat.
		await inbox.tick();
		expect(sent).toEqual([]);
		release();
		await triage.idle();
		expect(sent).toEqual([{ chatId: 5, level: "later", probability: 0.8 }]);
	});

	test("weighs a message that came after the owner turned sorting on, though the machine heard of the switch only later", async () => {
		const { chat, inbox, state, sent, jev, logs, advance, seconds, tick } = setup();
		state.enabled = false;
		inbox.refresh();
		chat.add(45, { app: "telegram", type: "CHAT_TYPE_GROUP", read: 1 });
		chat.post(45, LAN, "tin đã đọc hôm qua");
		// Came while sorting was off, never read: it never goes out.
		chat.post(45, MINH, "tin lúc còn tắt", { date: seconds() - 600 });
		// The owner turns sorting on; a message comes 44 s later, and the machine's next heartbeat 2 s after it.
		state.since = seconds() * 1000 + 300;
		advance(44_000);
		chat.post(45, LAN, "anh xem giúp em bản build mới", { date: seconds() });
		advance(2_000);
		state.enabled = true;
		inbox.refresh();
		await tick();
		expect(jev.bodies).toEqual([]); // still gathering
		advance(GATHER);
		await tick();
		expect(sent).toEqual([{ chatId: 45, level: "now", probability: 0.9 }]);
		expect(jev.bodies[0]).toContain("bản build mới");
		expect(jev.bodies[0]).not.toContain("tin lúc còn tắt");
		expect(logs.filter((l) => l.startsWith("inbox:"))).toEqual([]);
	});

	test("a chat first seen with only messages from before sorting was on, or levelled already, is left as it is and the log says so", async () => {
		const { chat, state, jev, logs, advance, seconds, tick } = setup();
		state.since = seconds() * 1000;
		chat.add(5, { app: "zalo", type: "CHAT_TYPE_PRIVATE" });
		chat.post(5, LAN, "tin trước khi bật", { date: seconds() - 60 });
		chat.add(6, { app: "telegram", type: "CHAT_TYPE_PRIVATE", level: "INBOX_LEVEL_LATER" });
		chat.post(6, LAN, "đã xếp rồi", { date: seconds() });
		await tick();
		advance(GATHER);
		await tick();
		expect(jev.bodies).toEqual([]);
		expect(logs).toContain("inbox: sorting starts; 2 chats with unread messages from before are left as they are");
	});

	test("says why a chat it read was not weighed: nothing new of others above the read position", async () => {
		const { chat, jev, logs, advance, tick } = setup();
		chat.add(5, { app: "telegram", type: "CHAT_TYPE_PRIVATE" });
		chat.post(5, LAN, "chào");
		await tick();
		const five = chat.chats.get(5);
		if (five) five.spec.read = 1;
		chat.post(5, LAN, "", { action: { title: "Nhóm mới" } });
		await tick();
		advance(GATHER);
		await tick();
		expect(jev.bodies).toEqual([]);
		expect(logs).toContain("inbox: chat 5 not weighed: no new message of others above the read position");
	});

	test("says when the server kept no level because the owner read the chat meanwhile", async () => {
		const { chat, logs, advance, tick } = setup({ submit: async () => false });
		chat.add(5, { app: "telegram", type: "CHAT_TYPE_PRIVATE" });
		chat.post(5, LAN, "chào");
		await tick();
		chat.post(5, LAN, "anh ơi");
		await tick();
		advance(GATHER);
		await tick();
		expect(logs).toContain("inbox: the server kept no level for chat 5 (read meanwhile)");
	});

	test("a forum read in its topic is not weighed, though its chat-wide read position stays behind", async () => {
		const { chat, jev, sent, advance, tick } = setup();
		chat.add(45, { app: "telegram", type: "CHAT_TYPE_GROUP", forum: true, read: 1, topics: { 1: 1 } });
		chat.post(45, LAN, "chào", { topic_id: 1 });
		await tick();
		chat.post(45, LAN, "anh xem giúp em bản build mới", { topic_id: 1 });
		// The user read topic 1 to its newest message (in the other app): only that topic's position moved.
		const forum = chat.chats.get(45);
		if (forum) forum.spec.topics = { 1: 2 };
		await tick();
		advance(GATHER);
		await tick();
		expect(jev.bodies).toEqual([]);
		expect(sent).toEqual([]);
		expect(chat.count("get_messages")).toBe(0);
	});

	test("in a forum only the messages above their own topic's read position go to Jev", async () => {
		const { chat, jev, sent, advance, tick } = setup();
		chat.add(45, { app: "telegram", type: "CHAT_TYPE_GROUP", forum: true, read: 1, topics: { 1: 1, 2: 0 } });
		chat.post(45, LAN, "chào", { topic_id: 1 });
		await tick();
		chat.post(45, LAN, "tin đã đọc trong topic hạ tầng", { topic_id: 1 });
		chat.post(45, MINH, "máy chủ đầy ổ rồi anh ơi", { topic_id: 2 });
		const forum = chat.chats.get(45);
		if (forum) forum.spec.topics = { 1: 2, 2: 0 };
		await tick();
		advance(GATHER);
		await tick();
		expect(sent).toEqual([{ chatId: 45, level: "now", probability: 0.9 }]);
		expect(jev.bodies).toHaveLength(1);
		expect(jev.bodies[0]).toContain("máy chủ đầy ổ");
		expect(jev.bodies[0]).not.toContain("tin đã đọc");
		expect(chat.count("get_forum_topics")).toBe(1);
	});
});
