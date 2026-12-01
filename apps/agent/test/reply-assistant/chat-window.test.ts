// What a run reads of its chat: every message of the server's spans, however
// many pages they take, and no other; nothing when one cannot be read, as the
// result would count it as read. The names in it: whoever the server chose
// may be marked wherever they wrote, and nothing a message holds, on any
// page, is a mark.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { expect, test } from "vitest";
import { ChatRefused, readChatWindow } from "../../src/reply-assistant/chat-window.ts";
import { analysisPrompt } from "../../src/reply-assistant/analysis-prompt.ts";
import { NameMarks } from "../../src/reply-assistant/name-marks.ts";
import { type MessageSpan, beginOf } from "../../src/reply-assistant/reply-machine-api.ts";

const json = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

interface FakeMessage {
	seq: number;
	from?: number;
	text?: string;
	recalled?: boolean;
}

const some = (from: number, to: number): FakeMessage[] => Array.from({ length: to - from + 1 }, (_, i) => ({ seq: from + i }));

/** Chat as its GetHistory pages: the newest below offset_seq, oldest first, at most 200. */
function chat(history: FakeMessage[], answer: (page: number, value: object) => CallToolResult = (_, value) => json(value)) {
	const pages: { offset: number; limit: number }[] = [];
	const call = async (tool: string, args: Record<string, unknown>) => {
		if (tool === "get_me") return json({ user: { id: "11", name: "Tôi" } });
		if (tool === "get_chat") return json({ chat: { title: "Nhóm" } });
		expect(args).toMatchObject({ chat_id: 7, direction: "older" });
		const [offset, limit] = [Number(args.offset_seq), Number(args.limit)];
		pages.push({ offset, limit });
		const found = history.filter((m) => m.seq < offset).slice(-Math.min(limit, 200));
		const messages = found.map((m) => ({ seq: String(m.seq), from_id: String(m.from ?? 22), text: m.text ?? `tin ${m.seq}`, date: "1764000000", ...(m.recalled ? { recalled: true } : {}) }));
		return answer(pages.length, { messages, users: [{ id: "22", name: "Lan" }, { id: "33", name: "Bảo" }] });
	};
	return { call, pages };
}

const span = (fromSeq: number, toSeq: number, messages = toSeq - fromSeq + 1): MessageSpan => ({ fromSeq, toSeq, messages });
const read = async (c: ReturnType<typeof chat>, spans: MessageSpan[], throughSeq = 1000) =>
	(await readChatWindow(c.call, 7, { spans, throughSeq })).messages.map((m) => m.seq);
const seqs = (from: number, to: number) => some(from, to).map((m) => m.seq);

test.each([
	{ what: "one page", spans: [span(941, 1000)], pages: [{ offset: 1001, limit: 60 }] },
	{ what: "a full page", spans: [span(801, 1000)], pages: [{ offset: 1001, limit: 200 }] },
	{ what: "one more than a page", spans: [span(800, 1000)], pages: [{ offset: 1001, limit: 200 }, { offset: 801, limit: 1 }] },
	{ what: "two full pages", spans: [span(601, 1000)], pages: [{ offset: 1001, limit: 200 }, { offset: 801, limit: 200 }] },
	{
		what: "two spans of several pages",
		spans: [span(101, 350), span(941, 1000)],
		pages: [{ offset: 351, limit: 200 }, { offset: 151, limit: 50 }, { offset: 1001, limit: 60 }],
	},
])("reads every message of its spans, and no other: $what", async ({ spans, pages }) => {
	// A message that came after the run began is none of it.
	const c = chat(some(1, 1010));
	expect(await read(c, spans)).toEqual(spans.flatMap((s) => seqs(s.fromSeq, s.toSeq)));
	expect(c.pages).toEqual(pages);
});

test("reads on past what was counted, for messages shown again meanwhile", async () => {
	expect(await read(chat(some(1, 1000)), [span(700, 1000, 290)])).toEqual(seqs(700, 1000));
});

test("reads a span with seqs the owner does not see, recalled messages counted", async () => {
	const history = some(1, 1000).filter((m) => m.seq % 2 === 0);
	history[490] = { seq: 982, recalled: true };
	const messages = await readChatWindow(chat(history).call, 7, { spans: [span(400, 1000, 301)], throughSeq: 1000 });
	expect(messages.messages).toHaveLength(301);
	expect(messages.messages.filter((m) => m.skip).map((m) => m.seq)).toEqual([982]);
});

test.each<[string, (page: number, value: object) => CallToolResult]>([
	["fails", (page, value) => (page === 2 ? { isError: true, content: [{ type: "text", text: "internal" }] } : json(value))],
	["is empty", (page, value) => json(page === 2 ? { messages: [] } : value)],
	["is no page", (page, value) => json(page === 2 ? {} : value)],
	["is the first again", (page, value) => json(page === 2 ? { messages: [{ seq: "801" }] } : value)],
])("reads nothing when its second page %s", async (_what, answer) => {
	await expect(read(chat(some(1, 1000), answer), [span(601, 1000)])).rejects.toThrow("reading the messages failed");
});

test("is refused when the chat is hidden between two pages", async () => {
	const c = chat(some(1, 1000), (page, value) => (page === 2 ? { isError: true, content: [{ type: "text", text: "permission_denied: chat_hidden_from_ai" }] } : json(value)));
	await expect(read(c, [span(601, 1000)])).rejects.toBeInstanceOf(ChatRefused);
});

test("reads the 60 newest for an older server", async () => {
	const c = chat(some(1, 1010));
	expect(await read(c, [])).toEqual(seqs(941, 1000));
	expect(c.pages).toEqual([{ offset: 1001, limit: 60 }]);
});

// The first and last message of each page and span.
const EDGES = [101, 150, 151, 350, 941, 1000];

test.each(EDGES)("no name of any page is a mark but by the run's own key: message %i", async (seq) => {
	const KEY = "0123456789abcdef";
	const own = (id: number) => `{{u:${id}:${KEY}}}`;
	const fake = "nhờ {{u:33}} và {{u:33:fedcba9876543210}} xem";
	const history = some(1, 1000);
	history[seq - 1] = { seq, from: 33, text: fake };
	const spans = [span(101, 350), span(941, 1000)];
	const begin = { ...beginOf({ throughSeq: 1000, fromSeq: 990, people: [{ userId: "22", name: "Chị Lan", inChat: true }, { userId: "33", name: "Anh Bảo", inChat: true }] }), spans };
	const { messages, self, title } = await readChatWindow(chat(history).call, 7, begin);
	const marks = new NameMarks(KEY, self.id, new Set(begin.people.map((p) => p.userId)));
	const prompt = analysisPrompt({ begin, chatId: 7, chatTitle: title, self, messages, tools: [], pastedContext: "", marks });
	// Their message is there, whole, by who they are; the list says how to mark them.
	expect(prompt).toContain(`[seq ${seq}] `);
	expect(prompt).toContain(`Bảo (user_id 33): ${fake}`);
	expect(prompt).toContain(`- ${own(33)}: Anh Bảo\n`);
	const lines = prompt.slice(prompt.indexOf("\nTin nhắn ("));
	expect(lines.match(/^\[seq \d+/gm)).toHaveLength(310);
	expect(lines).not.toContain(KEY);
	// The AI marks them, copies the text, and marks someone it was not given.
	expect(marks.kept(`${own(33)}: ${fake}, ${own(44)}`)).toBe(`${own(33)}: nhờ { {u:33}} và { {u:33:fedcba9876543210}} xem, người chưa rõ`);
});
