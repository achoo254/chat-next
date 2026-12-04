import { ChatAccessAction, ChatAccessScope, type ChatAccessState } from "@achoo254/chat-proto/remote/remote";
import { describe, expect, test } from "vitest";
import { appliedAction, appliedWhilePushing, draftOf, freeAllowed, offered, relativeFolders, settingsOf } from "../src/messaging/settings/chat-access-model.ts";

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
