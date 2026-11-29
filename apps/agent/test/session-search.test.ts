// Searching the machine's earlier AI sessions (chat_search_sessions): words found without case or Vietnamese marks,
// the panel's context block left out, the best sessions first; and the tool leaves out the sessions of a chat hidden
// from AI (or one Chat's server does not answer for), and links each session it shows.
import { create } from "@bufbuild/protobuf";
import { ItemSchema, Role, type Item } from "@achoo254/chat-proto/remote/remote";
import { describe, expect, test } from "vitest";
import { type SearchableSession, fold, queryTerms, searchSessions } from "../src/core/session-search.ts";
import { ToolTable } from "../src/mcp/groups.ts";
import { redact } from "../src/mcp/redact.ts";
import { failure, ok } from "../src/mcp/mcp-result.ts";
import { registerSessionSearchTools } from "../src/mcp/session-search-tools.ts";
import { textOf } from "./support/mcp-harness.ts";

let next = 0;
function said(role: Role, text: string): Item {
	next += 1;
	return create(ItemSchema, { id: `i${next}`, body: { case: "text", value: { role, text } } });
}

function session(id: string, items: Item[], extra: Partial<SearchableSession> = {}): SearchableSession {
	return { id, title: `Phiên ${id}`, updatedAt: 1_000, items, ...extra };
}

describe("searchSessions", () => {
	test("folds case and Vietnamese marks without moving characters", () => {
		expect(fold("Đã CHỐT Kế hoạch")).toBe("da chot ke hoach");
		expect(fold("Đã CHỐT").length).toBe("Đã CHỐT".length);
		expect(queryTerms("Kế hoạch, a deploy!")).toEqual(["ke", "hoach", "deploy"]);
	});

	test("finds the words without marks, ranks the message holding more of them first, and cuts an excerpt around them", () => {
		const long = `${"x ".repeat(300)}chốt kế hoạch deploy vào thứ hai ${"y ".repeat(300)}`;
		const sessions = [
			session("a", [said(Role.USER, "deploy xong chưa?")], { updatedAt: 3_000 }),
			session("b", [said(Role.ASSISTANT, long)], { updatedAt: 2_000 }),
			session("c", [said(Role.USER, "chuyện khác")]),
		];
		const hits = searchSessions(sessions, "ke hoach deploy", 5);
		expect(hits.map((h) => h.threadId)).toEqual(["b", "a"]);
		const excerpt = hits[0]?.snippets[0];
		expect(excerpt?.role).toBe("assistant");
		expect(excerpt?.text).toContain("chốt kế hoạch deploy");
		expect(excerpt?.text.startsWith("…")).toBe(true);
		expect(excerpt?.text.length).toBeLessThan(300);
	});

	test("leaves the panel's context block (chat details, memory index) out of the search", () => {
		const first = "<chat_context>\nHội thoại: Team\n<memory_index>\n- Deploy: thứ hai\n</memory_index>\n</chat_context>\nchào";
		expect(searchSessions([session("a", [said(Role.USER, first)])], "deploy", 5)).toEqual([]);
		expect(searchSessions([session("a", [said(Role.USER, first)])], "chào", 5).map((h) => h.threadId)).toEqual(["a"]);
	});

	test("takes the secrets out of the whole message before cutting its excerpt, and never matches inside one", () => {
		// Built at run time: a long key whose name is far before the word searched for.
		const key = ["sk", "proj", "A1b2C3d4E5".repeat(10)].join("-");
		const message = `${["OPENAI", "API", "KEY"].join("_")}=${key} ${"x ".repeat(80)}dùng cho deploy`;
		const hits = searchSessions([session("a", [said(Role.USER, message)])], "deploy", 5, redact);
		const excerpt = hits[0]?.snippets[0]?.text ?? "";
		expect(excerpt).toContain("dùng cho deploy");
		expect(excerpt).not.toContain("A1b2C3d4E5");
		expect(searchSessions([session("a", [said(Role.USER, message)])], "A1b2C3d4E5", 5, redact)).toEqual([]);
	});

	test("says a user message of a session holding other people's messages may be someone else's", () => {
		const hits = searchSessions([session("a", [said(Role.USER, "[Tin mới từ Lan] quyết định deploy thứ hai"), said(Role.ASSISTANT, "ok deploy")], { fromOthers: true })], "deploy", 5);
		expect(hits[0]?.snippets.map((s) => s.role)).toEqual(["others", "assistant"]);
	});

	test("never cuts an excerpt inside a character made of two code units", () => {
		const text = `${"😀".repeat(200)} deploy ${"😀".repeat(200)}`;
		const excerpt = searchSessions([session("a", [said(Role.USER, text)])], "deploy", 5)[0]?.snippets[0]?.text ?? "";
		expect(excerpt).toContain("deploy");
		expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(excerpt)).toBe(false);
	});

	test("finds nothing for a query without a word worth looking for, and keeps to the limit", () => {
		const sessions = ["a", "b", "c"].map((id) => session(id, [said(Role.USER, "deploy")]));
		expect(searchSessions(sessions, "a", 5)).toEqual([]);
		expect(searchSessions(sessions, "deploy", 2)).toHaveLength(2);
	});
});

describe("chat_search_sessions", () => {
	function tool(hits: SearchableSession[], hidden: Set<number>) {
		const asked: number[] = [];
		const table = new ToolTable();
		registerSessionSearchTools(table, {
			search: (query, opts) => searchSessions(hits.filter((h) => opts.chatId === undefined || h.chatId === opts.chatId), query, opts.limit),
			url: (threadId) => `https://chat.example/ai/3/s/${threadId}`,
			callApp: async (_tool, args) => {
				const chatId = Number(args.chat_id);
				asked.push(chatId);
				if (chatId === 99) throw new Error("offline");
				return hidden.has(chatId) ? failure(new Error("chat_hidden_from_ai")) : ok({ id: chatId });
			},
		});
		return { asked, call: async (args: Record<string, unknown>) => JSON.parse(textOf(await table.call("search_sessions", args))) as { sessions: { title: string; chat_id?: number; url: string; date: string; excerpts: string[] }[] } };
	}

	test("leaves out the sessions of a chat hidden from AI or not answered for, asking once per chat", async () => {
		const t = tool(
			[
				session("open", [said(Role.USER, "deploy plan")], { chatId: "7", updatedAt: Date.UTC(2026, 10, 20) }),
				session("hidden", [said(Role.USER, "deploy plan")], { chatId: "8" }),
				session("hidden2", [said(Role.USER, "deploy")], { chatId: "8" }),
				session("offline", [said(Role.USER, "deploy")], { chatId: "99" }),
				session("agent", [said(Role.ASSISTANT, "deploy")]),
			],
			new Set([8]),
		);
		const found = await t.call({ query: "deploy" });
		expect(found.sessions.map((s) => s.title)).toEqual(["Phiên open", "Phiên agent"]);
		expect(found.sessions[0]).toMatchObject({ chat_id: 7, date: "2026-11-20", url: "https://chat.example/ai/3/s/open", excerpts: ["User: deploy plan"] });
		expect(found.sessions[1]?.chat_id).toBeUndefined();
		expect(t.asked.sort()).toEqual([7, 8, 99]);
	});

	test("keeps to one chat's sessions when asked, and to the limit", async () => {
		const t = tool([session("a", [said(Role.USER, "deploy")], { chatId: "7" }), session("b", [said(Role.USER, "deploy")], { chatId: "7" }), session("c", [said(Role.USER, "deploy")])], new Set());
		expect((await t.call({ query: "deploy", chat_id: 7 })).sessions.map((s) => s.title).sort()).toEqual(["Phiên a", "Phiên b"]);
		expect((await t.call({ query: "deploy", limit: 1 })).sessions).toHaveLength(1);
	});
});
