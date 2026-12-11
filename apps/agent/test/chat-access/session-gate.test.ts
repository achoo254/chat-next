import { describe, expect, test } from "vitest";
import { type SessionGate, sessionGateDecision } from "../../src/chat-access/session-gate.ts";

const gate = (over: Partial<SessionGate> = {}): SessionGate => ({
	scope: "folders",
	action: "ask",
	dirs: ["/data/chat/7", "/work/a"],
	blocked: ["/work/a/private"],
	cwd: "/data/chat/7",
	ownMcpPrefix: "mcp__tunelo__",
	...over,
});
const decide = (tool: string, input: Record<string, unknown>, over: Partial<SessionGate> = {}) => sessionGateDecision(tool, input, gate(over))?.decision;

describe("sessionGateDecision", () => {
	test("read only refuses what changes, runs or reaches out, and lets reads go", () => {
		const g = { action: "read-only" } as const;
		expect(decide("Write", { file_path: "/work/a/x" }, g)).toBe("deny");
		expect(decide("Bash", { command: "ls" }, g)).toBe("deny");
		expect(decide("WebFetch", { url: "https://example.test" }, g)).toBe("deny");
		expect(decide("WebSearch", { query: "example" }, g)).toBe("deny");
		expect(decide("PowerShell", { command: "Get-ChildItem" }, g)).toBe("deny");
		expect(decide("Read", { file_path: "/work/a/x" }, g)).toBeUndefined();
		expect(decide("mcp__other__tool", {}, g)).toBe("deny");
	});

	test("read only closes tunelo's own write tools and keeps its reads, the search of earlier sessions and remembering", () => {
		const g = { action: "read-only" } as const;
		for (const tool of ["chat_send_message", "chat_send_file", "chat_send_to_session", "kb_save_note", "kb_update_note", "open_http_tunnel", "revoke_linked_machine", "open_browser", "request_takeover", "virtual_authenticator"]) {
			expect(decide(`mcp__tunelo__${tool}`, {}, g)).toBe("deny");
		}
		for (const tool of ["chat_search_messages", "chat_search_sessions", "chat_list_remote_sessions", "kb_search", "kb_remember", "kb_memory_index", "list_local_tunnels", "advisor_weigh"]) {
			expect(decide(`mcp__tunelo__${tool}`, {}, g)).toBeUndefined();
		}
		expect(decide("mcp__tunelo__chat_send_message", {}, { action: "ask" })).toBeUndefined();
	});

	test("asking is the floor for what changes, runs or reaches out, and for a server outside tunelo", () => {
		expect(decide("Edit", { file_path: "/work/a/x" })).toBe("ask");
		expect(decide("Bash", { command: "ls" })).toBe("ask");
		expect(decide("PowerShell", { command: "Get-ChildItem" })).toBe("ask");
		// The network is asked about on the whole machine too, where no path is checked.
		expect(decide("WebSearch", { query: "example", mode: "standard" }, { scope: "machine" })).toBe("ask");
		expect(decide("WebFetch", { url: "https://example.test", prompt: "title" }, { scope: "machine" })).toBe("ask");
		expect(decide("mcp__other__tool", {})).toBe("ask");
		expect(decide("mcp__tunelo__kb_search", {})).toBeUndefined();
		expect(decide("Read", { file_path: "/work/a/x" })).toBeUndefined();
	});

	test("never asking asks nothing, except for a server outside tunelo", () => {
		const g = { action: "free", scope: "machine" } as const;
		expect(decide("Bash", { command: "ls" }, g)).toBeUndefined();
		expect(decide("Write", { file_path: "/anywhere/x" }, g)).toBeUndefined();
		expect(decide("mcp__other__tool", {}, g)).toBe("ask");
	});

	test("outside the chat's folders is refused by a path and by a command, relative paths count from the chat's folder", () => {
		expect(decide("Read", { file_path: "/etc/hosts" })).toBe("deny");
		expect(decide("Read", { file_path: "../../elsewhere" })).toBe("deny");
		expect(decide("Read", { file_path: "notes.txt" })).toBeUndefined();
		expect(decide("Bash", { command: "cat /etc/hosts" })).toBe("deny");
		expect(decide("Bash", { command: "cat ~/.zshrc" })).toBe("deny");
		expect(decide("Bash", { command: "cat ../../x" })).toBe("deny");
		expect(decide("Bash", { command: "cat /work/a/readme.md" })).toBe("ask");
		expect(decide("Bash", { command: "echo hi" })).toBe("ask");
	});

	test("the whole machine is not fenced to folders, only the closed ones", () => {
		const g = { scope: "machine", action: "ask" } as const;
		expect(decide("Read", { file_path: "/etc/hosts" }, g)).toBeUndefined();
		expect(decide("Read", { file_path: "/work/a/private/k.txt" }, g)).toBe("deny");
		expect(decide("Bash", { command: "cat /work/a/private/k.txt" }, g)).toBe("deny");
	});

	test("the narrowest scope reaches only the chat's own folder", () => {
		const g = { scope: "chat-only", dirs: ["/data/chat/7"] } as const;
		expect(decide("Read", { file_path: "/work/a/x" }, g)).toBe("deny");
		expect(decide("Read", { file_path: "/data/chat/7/notes" }, g)).toBeUndefined();
	});
	test("writing the AI's own memory of a folder is asked about even when never asking is on", () => {
		const g = { scope: "machine", action: "free" } as const;
		expect(decide("Write", { file_path: "/home/u/.claude/projects/-work-a/memory/note.md" }, g)).toBe("ask");
		expect(decide("Read", { file_path: "/home/u/.claude/projects/-work-a/memory/note.md" }, g)).toBeUndefined();
		expect(decide("Write", { file_path: "/work/a/notes.md" }, g)).toBeUndefined();
	});
});

describe("sessionGateDecision: what the review found", () => {
	const dirs = ["/work/a"];
	const closed = ["/work/a/private"];
	test("a search from above a closed folder is refused, and a glob that names the closed folder too", () => {
		const g = { dirs, blocked: closed, action: "ask" } as const;
		expect(decide("Grep", { path: "/work/a", pattern: "." }, g)).toBe("deny");
		expect(decide("Grep", { pattern: "x", glob: "private/**" }, { ...g, cwd: "/work/a" })).toBe("deny");
		expect(decide("Glob", { pattern: "private/**", path: "/work/a" }, g)).toBe("deny");
		expect(decide("Glob", { pattern: "/work/a/private/*" }, g)).toBe("deny");
		expect(decide("Grep", { path: "/work/a/src", pattern: "." }, g)).toBeUndefined();
		expect(decide("Grep", { pattern: "private" }, { ...g, cwd: "/work/a/src" })).toBeUndefined();
	});
	test("a closed folder is closed by another spelling of its path, and in a command", () => {
		const g = { dirs, blocked: closed, action: "free", scope: "machine" } as const;
		expect(decide("Read", { file_path: "/work/a/x/../private/k" }, g)).toBe("deny");
		expect(decide("Bash", { command: "cd /work/a && cat private/k" }, g)).toBe("deny");
		expect(decide("Bash", { command: "cat /work/a/private/k" }, g)).toBe("deny");
		expect(decide("Bash", { command: "cat /work/a/readme" }, g)).toBeUndefined();
	});
	test("a tool the gate has not heard of is closed to read only and asked about otherwise", () => {
		expect(decide("SomeNewTool", {}, { action: "read-only" })).toBe("deny");
		expect(decide("PowerShell", { command: "dir" }, { action: "read-only" })).toBe("deny");
		expect(decide("SomeNewTool", {}, { action: "ask" })).toBe("ask");
		expect(decide("ToolSearch", {}, { action: "read-only" })).toBeUndefined();
		expect(decide("Agent", {}, { action: "ask" })).toBeUndefined();
		expect(decide("SomeNewTool", {}, { action: "free", scope: "machine" })).toBeUndefined();
	});
});

test("a command that moves into a closed folder first is refused", () => {
	const g = { dirs: ["/work/a"], blocked: ["/work/a/private"], action: "free", scope: "machine" } as const;
	expect(decide("Bash", { command: "cd /work/a/private && cat k" }, { ...g, cwd: "/work/a" })).toBe("deny");
	expect(decide("Bash", { command: "cd private && cat k" }, { ...g, cwd: "/work/a" })).toBe("deny");
	expect(decide("Bash", { command: "cd src && cat k" }, { ...g, cwd: "/work/a" })).toBeUndefined();
});
