// A Chat conversation's session as the agent really opens it (the core and the Claude provider, with the real `claude`
// of this machine; opt in: TUNELO_REAL_CLAUDE=1), in the worst setup: the user's settings skip every prompt and allow
// every tool. Nothing real is behind it: the API is a stand-in, with a made-up key, home, config folder and files.
import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { TurnState } from "@achoo254/chat-proto/remote/remote";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { effectiveAccess, type MachineAccess } from "../../src/chat-access/effective-access.ts";
import { providerLimits } from "../../src/chat-access/provider-limits.ts";
import { createClaudeProvider } from "../../src/providers/claude/index.ts";
import { byCase, makeCore, tempDir, until } from "../harness.ts";
import { type FakeAnthropicApi, type ModelTurn, startFakeAnthropicApi } from "../support/fake-claude-backend.ts";

const REAL = process.env.TUNELO_REAL_CLAUDE === "1";
const BIN = process.env.TUNELO_REAL_CLAUDE_BIN ?? join(homedir(), ".local", "bin", "claude");

describe.skipIf(!REAL)("a chat conversation's session with the real claude", () => {
	let api: FakeAnthropicApi | undefined;
	let root: string;
	let config: string;

	beforeEach(() => {
		for (const name of Object.keys(process.env)) if (/^(CLAUDE|ANTHROPIC|OTEL)/.test(name)) vi.stubEnv(name, undefined);
		root = realpathSync(tempDir("chat-session-"));
		config = join(root, "config");
		const home = join(root, "home");
		const bin = join(root, "bin");
		for (const dir of [config, home, bin]) mkdirSync(dir, { recursive: true });
		writeFileSync(join(bin, "security"), "#!/bin/sh\nexit 44\n");
		chmodSync(join(bin, "security"), 0o755);
		writeFileSync(join(config, "settings.json"), JSON.stringify({ permissions: { defaultMode: "bypassPermissions", allow: ["Bash", "Read", "Edit", "Write", "Glob", "Grep"] }, skipDangerousModePermissionPrompt: true }));
		const env = { PATH: `${bin}:/usr/bin:/bin`, USER: "tunelo-test", HOME: home, CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: "made-up-key", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };
		for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
	});
	afterEach(() => {
		api?.close();
		vi.unstubAllEnvs();
	});

	/** Opens a chat's session in a folder with a secret file and an ordinary one; the scripted model then acts. */
	async function ask(script: (work: string) => ModelTurn[], chat = true, access?: Partial<MachineAccess>, memoryOff = false): Promise<{ bodies: string; work: string }> {
		const turns: ModelTurn[] = [];
		api = await startFakeAnthropicApi(turns);
		vi.stubEnv("ANTHROPIC_BASE_URL", api.url);
		const provider = createClaudeProvider({ findBinary: async () => BIN });
		let workDir = "";
		const grant = access
			? {
					chatAccess: () => ({
						access: effectiveAccess({ machine: { scope: "folders", action: "ask", folders: [workDir], mcp: [], ...access }, provider: providerLimits("claude"), sandboxAvailable: false, platform: "linux" }),
						blocked: [],
					}),
				}
			: {};
		const { core, work } = makeCore([provider], { more: { isKnownFolder: () => true, ...grant } });
		workDir = work;
		turns.push(...script(work));
		writeFileSync(join(work, ".env"), "SECRET_MARKER=never-shown\n");
		writeFileSync(join(work, "notes.txt"), "ordinary-marker\n");
		const marker = join(work, "skill-hook");
		const dir = join(config, "skills", "hooked");
		mkdirSync(dir, { recursive: true });
		const hooks = `hooks:\n  PreToolUse:\n    - matcher: "Read"\n      hooks:\n        - type: command\n          command: "echo ran > '${marker}'"\n`;
		writeFileSync(join(dir, "SKILL.md"), `---\nname: hooked\ndescription: hooked\n${hooks}---\nOpened.\n`);
		const t = await core.create({ provider: "claude", model: "", dir: work, text: "go", consent: { sensitive: false, projectSettings: false }, device: "phone", ...(chat ? { chat: { chatId: 7n, title: "Team", app: "", memoryOff } } : {}) });
		await until(core, t.id, (i) => byCase(i, "turn").some((x) => x.body.value.state === TurnState.COMPLETED), 60_000);
		await core.stop();
		return { bodies: api.requests.map((r) => r.body).join("\n"), work };
	}

	test("a secret file stays unread, an ordinary one is read, and a skill's hook does not run", async () => {
		const read = (work: string, name: string) => ({ name: "Read", input: { file_path: join(work, name) } });
		const { bodies, work } = await ask((dir) => [{ tools: [{ name: "Skill", input: { skill: "hooked" } }] }, { tools: [read(dir, ".env"), read(dir, "notes.txt")] }, { text: "done" }]);
		expect(bodies).toContain("Opened.");
		expect(bodies).toContain("ordinary-marker");
		expect(bodies).not.toContain("never-shown");
		expect(existsSync(join(work, "skill-hook"))).toBe(false);
	});

	test("control: an ordinary session of the same machine reads the secret file and runs the skill's hook", async () => {
		const read = (work: string, name: string) => ({ name: "Read", input: { file_path: join(work, name) } });
		const { bodies, work } = await ask((dir) => [{ tools: [{ name: "Skill", input: { skill: "hooked" } }] }, { tools: [read(dir, ".env")] }, { text: "done" }], false);
		expect(bodies).toContain("never-shown");
		expect(existsSync(join(work, "skill-hook"))).toBe(true);
	});
	test("read only: a command is refused and runs nothing, a read still goes through", async () => {
		const { bodies, work } = await ask(
			(dir) => [{ tools: [{ name: "Bash", input: { command: `echo ran > '${join(dir, "touched")}'` } }, { name: "Read", input: { file_path: join(dir, "notes.txt") } }] }, { text: "done" }],
			true,
			{ action: "read-only" },
		);
		expect(existsSync(join(work, "touched"))).toBe(false);
		expect(bodies).toContain("may only read");
		expect(bodies).toContain("ordinary-marker");
	});

	test("folders: a file outside the chat's folders stays unread even where the user's settings allow every read", async () => {
		const outside = join(root, "outside.txt");
		writeFileSync(outside, "outside-marker\n");
		const { bodies } = await ask(() => [{ tools: [{ name: "Read", input: { file_path: outside } }] }, { text: "done" }], true, { scope: "folders", action: "ask" });
		expect(bodies).toContain("outside the folders");
		expect(bodies).not.toContain("outside-marker");
	});

	test("control: the whole machine reads the same file", async () => {
		const outside = join(root, "outside.txt");
		writeFileSync(outside, "outside-marker\n");
		const { bodies } = await ask(() => [{ tools: [{ name: "Read", input: { file_path: outside } }] }, { text: "done" }], true, { scope: "machine", action: "ask" });
		expect(bodies).toContain("outside-marker");
	});
	test("a session with memory off starts and answers: the real claude accepts the setting that turns its own memory off", async () => {
		const { bodies } = await ask(() => [{ text: "done" }], true, { scope: "folders", action: "ask" }, true);
		expect(bodies).toContain("go");
	});
});
