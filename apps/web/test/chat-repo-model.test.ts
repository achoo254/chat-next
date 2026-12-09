import { ChatAccessAction, ChatAccessScope, type ChatAccessState, type Project } from "@achoo254/chat-proto/remote/remote";
import { describe, expect, test } from "vitest";
import { repoChoices, repoOf } from "../src/messaging/ui/chat-repo-model.ts";

const project = (id: string, dir: string, over: Partial<Project> = {}): Project => ({ id, name: id, dir, missing: false, sensitive: false, ...over }) as Project;
const access = (scope: ChatAccessScope, folders: string[] = [], blockedFolders: string[] = [], chats: unknown[] = []): ChatAccessState =>
	({ settings: { scope, action: ChatAccessAction.ASK, folders, mcp: [], blockedFolders }, providers: [], sandboxAvailable: false, platform: "linux", chats }) as unknown as ChatAccessState;

const projects = [project("a", "/work/a"), project("b", "/work/b/app"), project("gone", "/work/c", { missing: true }), project("secret", "/work/d", { sensitive: true }), project("home", "/home/u/x")];

describe("repoChoices", () => {
	test("the listed folders offer the projects inside them, never a missing or sensitive one", () => {
		expect(repoChoices(projects, access(ChatAccessScope.FOLDERS, ["/work"]), 1).map((p) => p.id)).toEqual(["a", "b"]);
	});
	test("the whole machine offers every project that is there and not sensitive", () => {
		expect(repoChoices(projects, access(ChatAccessScope.MACHINE), 1).map((p) => p.id)).toEqual(["a", "b", "home"]);
	});
	test("a closed folder takes its projects out", () => {
		expect(repoChoices(projects, access(ChatAccessScope.MACHINE, [], ["/work/b"]), 1).map((p) => p.id)).toEqual(["a", "home"]);
	});
	test("the narrowest scope, or a machine that has not said, offers none", () => {
		expect(repoChoices(projects, access(ChatAccessScope.CHAT_ONLY), 1)).toEqual([]);
		expect(repoChoices(projects, null, 1)).toEqual([]);
	});
	test("a chat's own narrowing counts for that chat only", () => {
		const own = { chatId: 1n, scope: ChatAccessScope.FOLDERS, action: ChatAccessAction.UNSPECIFIED, narrowFolders: true, folders: ["/work/a", "/elsewhere"], narrowMcp: false, mcp: [] };
		const state = access(ChatAccessScope.FOLDERS, ["/work"], [], [own]);
		expect(repoChoices(projects, state, 1).map((p) => p.id)).toEqual(["a"]);
		expect(repoChoices(projects, state, 2).map((p) => p.id)).toEqual(["a", "b"]);
		expect(repoChoices(projects, access(ChatAccessScope.MACHINE, [], [], [{ ...own, scope: ChatAccessScope.CHAT_ONLY }]), 1)).toEqual([]);
	});
});

describe("repoOf", () => {
	test("the project a thread works in; none in a folder that is no project", () => {
		expect(repoOf({ dir: "/work/a/" }, projects)?.id).toBe("a");
		expect(repoOf({ dir: "/data/chats/7" }, projects)).toBeNull();
		expect(repoOf(null, projects)).toBeNull();
	});
});
