import { describe, expect, test } from "vitest";
import { isSecretFileName, panelGuardRefusal } from "../../src/safety/panel-guard.ts";

const ctx = { cwd: "/work/repo", isSensitive: (p: string) => p.startsWith("/home/u/.ssh") };
const refused = (tool: string, input: Record<string, unknown>) => panelGuardRefusal(tool, input, ctx) !== undefined;
const FAKE_TOKEN = `ghp_${"a1B2".repeat(9)}`;

describe("isSecretFileName", () => {
	test.each([".env", ".env.production", "/work/repo/apps/.env.local", "server.pem", "C:\\keys\\id_rsa", "deploy.key", ".npmrc", "credentials.json", "/work/repo/.git/config"])("%s holds secrets", (name) => {
		expect(isSecretFileName(name)).toBe(true);
	});
	test.each([".env.example", ".env.sample", "id_rsa.pub", "environment.ts", "keyboard.ts", "README.md", "monkey.txt"])("%s does not", (name) => {
		expect(isSecretFileName(name)).toBe(false);
	});
});

describe("panelGuardRefusal", () => {
	test("file tools refuse a secret file inside the repo and a sensitive folder", () => {
		expect(refused("Read", { file_path: "/work/repo/.env" })).toBe(true);
		expect(refused("Edit", { file_path: "/work/repo/certs/site.pem", new_string: "x" })).toBe(true);
		expect(refused("Read", { file_path: "/home/u/.ssh/config" })).toBe(true);
		expect(refused("Read", { file_path: "/work/repo/.env.example" })).toBe(false);
		expect(refused("Read", { file_path: "/work/repo/src/index.ts" })).toBe(false);
	});
	test("searches for secret files are refused, ordinary searches are not", () => {
		expect(refused("Glob", { pattern: "**/.env*" })).toBe(true);
		expect(refused("Grep", { pattern: "TODO", glob: "*.pem" })).toBe(true);
		expect(refused("Grep", { pattern: "TODO", glob: "*.ts" })).toBe(false);
	});
	test("commands that name a secret file are refused, ordinary ones are not", () => {
		expect(refused("Bash", { command: "cat .env" })).toBe(true);
		expect(refused("Bash", { command: 'cp "apps/.env.production" /tmp/x' })).toBe(true);
		expect(refused("Bash", { command: "cat .env.example" })).toBe(false);
		expect(refused("Bash", { command: "git status" })).toBe(false);
		expect(refused("Bash", { command: "cat .git/config" })).toBe(true);
		expect(refused("Bash", { command: "git config --get user.name" })).toBe(false);
	});
	test("a credential in a written file or a command is refused", () => {
		expect(refused("Write", { file_path: "/work/repo/notes.md", content: `token ${FAKE_TOKEN}` })).toBe(true);
		expect(refused("Bash", { command: `curl -H "Authorization: ${FAKE_TOKEN}" https://example.test` })).toBe(true);
		expect(refused("Write", { file_path: "/work/repo/notes.md", content: "no secret here" })).toBe(false);
	});
});

describe("panelGuardHook", () => {
	test("denies a secret file read and lets an ordinary one go, in bypass mode too", async () => {
		const { panelGuardHook } = await import("../../src/providers/claude/index.ts");
		const hook = panelGuardHook({ dir: "/work/repo", isSensitive: ctx.isSensitive });
		const call = (file: string) => hook({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: file }, permission_mode: "bypassPermissions" } as never, undefined, { signal: new AbortController().signal });
		expect(await call("/work/repo/.env")).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
		expect(await call("/work/repo/src/a.ts")).toEqual({});
	});
});
