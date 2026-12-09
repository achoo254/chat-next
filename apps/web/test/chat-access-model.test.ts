import { ChatAccessAction, ChatAccessScope, type ChatAccessState } from "@achoo254/chat-proto/remote/remote";
import { describe, expect, test } from "vitest";
import { appliedAction, appliedWhilePushing, chatApplied, chatBody, chatChoices, chatOwnOf, draftOf, freeAllowed, offered, relativeFolders, settingsOf } from "../src/messaging/settings/chat-access-model.ts";

const state = (over: Partial<ChatAccessState> = {}): ChatAccessState =>
	({
		providers: [{ provider: "claude", scopes: [ChatAccessScope.CHAT_ONLY, ChatAccessScope.FOLDERS, ChatAccessScope.MACHINE], actions: [ChatAccessAction.READ_ONLY, ChatAccessAction.ASK, ChatAccessAction.FREE] }],
		sandboxAvailable: false,
		platform: "linux",
		...over,
	}) as ChatAccessState;

describe("chat access model", () => {
	test("a draft round-trips through the wire, dropping what is not an absolute path", () => {
		const draft = { ...draftOf(undefined), scope: "folders" as const, folders: "/work/a\nrelative/dir\nC:\\work\\b\n/work/a", mcp: "files\n\nmail", blocked: "/secret" };
		const wire = settingsOf(draft);
		expect(wire.folders).toEqual(["/work/a", "C:\\work\\b"]);
		expect(wire.mcp).toEqual(["files", "mail"]);
		expect(wire.blockedFolders).toEqual(["/secret"]);
		expect(relativeFolders(draft.folders)).toEqual(["relative/dir"]);
	});

	test("the defaults are the safe ones", () => {
		expect(draftOf(undefined)).toMatchObject({ scope: "folders", action: "ask" });
	});

	test("never asking goes only with the whole machine, and on a Mac only with a system fence", () => {
		expect(freeAllowed(state(), "machine")).toBe(true);
		expect(freeAllowed(state(), "folders")).toBe(false);
		expect(freeAllowed(state({ platform: "darwin" }), "machine")).toBe(false);
		expect(freeAllowed(state({ platform: "darwin", sandboxAvailable: true }), "machine")).toBe(true);
		expect(appliedAction(state({ platform: "darwin" }), "machine", "free")).toBe("ask");
		expect(appliedAction(state(), "machine", "free")).toBe("free");
		expect(appliedWhilePushing("free", true)).toBe("ask");
		expect(appliedWhilePushing("free", false)).toBe("free");
		expect(appliedWhilePushing("read-only", true)).toBe("read-only");
	});

	test("only levels some AI of the machine keeps are offered", () => {
		const narrow = state({ providers: [{ provider: "x", scopes: [], actions: [ChatAccessAction.READ_ONLY] }] as never });
		expect(offered(narrow)).toEqual({ scopes: [], actions: ["read-only"] });
		expect(offered(state()).actions).toEqual(["read-only", "ask", "free"]);
	});
});

describe("a chat's own access", () => {
	const machine = (scope: ChatAccessScope, action: ChatAccessAction, chats: unknown[] = []) =>
		state({ settings: { scope, action, folders: ["/work"], mcp: ["jira", "files"], blockedFolders: [] }, chats } as unknown as Partial<ChatAccessState>);
	const own = (over: Record<string, unknown>) => ({ chatId: 7n, scope: ChatAccessScope.UNSPECIFIED, action: ChatAccessAction.UNSPECIFIED, narrowFolders: false, folders: [], narrowMcp: false, mcp: [], ...over });

	test("a chat with none follows the machine", () => {
		expect(chatOwnOf(machine(ChatAccessScope.FOLDERS, ChatAccessAction.ASK), 7)).toBeNull();
		expect(chatApplied(machine(ChatAccessScope.FOLDERS, ChatAccessAction.ASK), 7, false)).toEqual({ scope: "folders", action: "ask", folders: ["/work"], mcp: ["jira", "files"], own: false });
	});

	test("narrows the machine, and a level wider than the machine's is not taken", () => {
		const s = machine(ChatAccessScope.FOLDERS, ChatAccessAction.READ_ONLY, [own({ scope: ChatAccessScope.MACHINE, action: ChatAccessAction.FREE, narrowFolders: true, folders: ["/work/a", "/other"] })]);
		expect(chatApplied(s, 7, false)).toEqual({ scope: "folders", action: "read-only", folders: ["/work/a"], mcp: [], own: true });
		const t = machine(ChatAccessScope.MACHINE, ChatAccessAction.ASK, [own({ scope: ChatAccessScope.CHAT_ONLY, narrowMcp: true, mcp: ["jira"] })]);
		expect(chatApplied(t, 7, false)).toMatchObject({ scope: "chat-only", action: "ask", mcp: [] });
		const u = machine(ChatAccessScope.MACHINE, ChatAccessAction.ASK, [own({ narrowMcp: true, mcp: ["jira", "unknown"] })]);
		expect(chatApplied(u, 7, false)?.mcp).toEqual(["jira"]);
	});

	test("offers only levels narrower than the machine's", () => {
		const choices = chatChoices(machine(ChatAccessScope.FOLDERS, ChatAccessAction.ASK), "folders");
		expect(choices.scopes).toEqual(["chat-only"]);
		expect(choices.actions).toEqual(["read-only"]);
	});

	test("the body sends a list only when it narrows, and nothing narrowed means back to the machine", () => {
		expect(chatBody(7, {}).chat).toMatchObject({ chatId: 7n, scope: ChatAccessScope.UNSPECIFIED, action: ChatAccessAction.UNSPECIFIED, narrowFolders: false, narrowMcp: false });
		expect(chatBody(7, { scope: "chat-only", mcp: [] }).chat).toMatchObject({ scope: ChatAccessScope.CHAT_ONLY, narrowMcp: true, mcp: [] });
	});
});
