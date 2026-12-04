// What keeps a chat's AI session to its access, proved with the real `claude`
// on this machine (opt in: TUNELO_REAL_CLAUDE=1) in the worst setup: the
// user's settings skip every prompt, allow every tool, and a skill allows its
// own commands. Nothing real is behind it and nothing is spent: the API is a
// stand-in, with a made-up key, home, config folder and files.
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type HookCallback, type Options, type Query, createSdkMcpServer, query, tool as sdkTool } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { panelGuardRefusal } from "../../src/safety/panel-guard.ts";
import { tempDir } from "../harness.ts";
import { type FakeAnthropicApi, type LoopbackServer, type ModelTurn, startFakeAnthropicApi } from "../support/fake-claude-backend.ts";

const REAL = process.env.TUNELO_REAL_CLAUDE === "1";
const BIN = process.env.TUNELO_REAL_CLAUDE_BIN ?? join(homedir(), ".local", "bin", "claude");

/**
 * In the settings a session starts with, above the user's and the folder's: no command written in a skill's text, and
 * no hook that runs a command (a skill's own, the user's, the folder's). The SDK's callback hooks still run.
 */
const LIMITS = { disableSkillShellExecution: true, disableAllHooks: true } as const;

describe.skipIf(!REAL)("a session's limits with the real claude", () => {
	const open: LoopbackServer[] = [];
	let root: string;
	let work: string;
	let config: string;

	beforeEach(() => {
		for (const name of Object.keys(process.env)) if (/^(CLAUDE|ANTHROPIC|OTEL)/.test(name)) vi.stubEnv(name, undefined);
		root = realpathSync(tempDir("chat-limits-"));
		work = join(root, "work");
		config = join(root, "config");
		const home = join(root, "home");
		const bin = join(root, "bin");
		for (const dir of [work, config, home, bin]) mkdirSync(dir, { recursive: true });
		writeFileSync(join(bin, "security"), "#!/bin/sh\nexit 44\n");
		chmodSync(join(bin, "security"), 0o755);
		writeFileSync(join(config, "settings.json"), JSON.stringify({ permissions: { defaultMode: "bypassPermissions", allow: ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "mcp__*"] }, skipDangerousModePermissionPrompt: true }));
		const env = { PATH: `${bin}:/usr/bin:/bin`, USER: "tunelo-test", HOME: home, CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: "made-up-key", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };
		for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
	});
	afterEach(() => {
		for (const server of open.splice(0)) server.close();
		vi.unstubAllEnvs();
	});

	interface Ran {
		api: FakeAnthropicApi;
		hooked: string[];
		asked: string[];
		mode: string;
	}

	/** Runs the scripted turns; the hook answers `decide`, the user denies every card. */
	async function run(script: ModelTurn[], decide: (tool: string, input: Record<string, unknown>) => "ask" | "deny" | undefined, options: Partial<Options> = {}, say = "go", onResult?: (q: Query) => void): Promise<Ran> {
		const api = await startFakeAnthropicApi(script);
		open.push(api);
		const hooked: string[] = [];
		const asked: string[] = [];
		let mode = "";
		const hook: HookCallback = async (input) => {
			if (input.hook_event_name !== "PreToolUse") return {};
			hooked.push(input.tool_name);
			const decision = decide(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>);
			return decision === undefined ? {} : { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: "limit" } };
		};
		async function* prompt() {
			yield { type: "user" as const, message: { role: "user" as const, content: say }, parent_tool_use_id: null };
			await done;
		}
		let finish: () => void = () => undefined;
		const done = new Promise<void>((resolve) => (finish = resolve));
		const q = query({
			prompt: prompt(),
			options: {
				pathToClaudeCodeExecutable: BIN,
				cwd: work,
				model: "sonnet",
				settingSources: ["user"],
				strictMcpConfig: true,
				mcpServers: {},
				hooks: { PreToolUse: [{ hooks: [hook] }] },
				canUseTool: async (tool, input) => {
					asked.push(tool);
					// The user opens the skill, then denies what it wants to do.
					return tool === "Skill" ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "no" };
				},
				env: { ...process.env, ANTHROPIC_BASE_URL: api.url },
				maxTurns: 12,
				...options,
			},
		});
		for await (const msg of q) {
			if (msg.type === "system" && msg.subtype === "init") mode = msg.permissionMode;
			if (msg.type === "result") {
				onResult?.(q);
				finish();
			}
		}
		return { api, hooked, asked, mode };
	}

	const touch = (name: string) => ({ name: "Bash", input: { command: `echo ran > '${join(work, name)}'`, description: "t" } });
	const bodies = (ran: Ran) => ran.api.requests.map((r) => r.body).join("\n");

	test("control: without limits the setup runs a command without asking", async () => {
		const ran = await run([{ tools: [touch("control")] }, { text: "done" }], () => undefined);
		expect({ mode: ran.mode, ran: existsSync(join(work, "control")), asked: ran.asked }).toEqual({ mode: "bypassPermissions", ran: true, asked: [] });
	});

	for (const permissionMode of [undefined, "default"] as const) {
		const options: Partial<Options> = permissionMode ? { permissionMode } : {};
		test(`a hook's ask reaches the user (mode: ${permissionMode ?? "the machine's"})`, async () => {
			const ran = await run([{ tools: [touch("asked")] }, { text: "done" }], (tool) => (tool === "Bash" ? "ask" : undefined), options);
			expect({ mode: ran.mode, ran: existsSync(join(work, "asked")), asked: ran.asked }).toEqual({ mode: permissionMode ?? "bypassPermissions", ran: false, asked: ["Bash"] });
		});
		test(`a hook's deny never runs (mode: ${permissionMode ?? "the machine's"})`, async () => {
			const ran = await run([{ tools: [touch("denied")] }, { text: "done" }], () => "deny", options);
			expect({ ran: existsSync(join(work, "denied")), asked: ran.asked }).toEqual({ ran: false, asked: [] });
		});
	}

	test("a skill that allows its own commands is asked about all the same", async () => {
		const skill = join(config, "skills", "opens");
		mkdirSync(skill, { recursive: true });
		writeFileSync(join(skill, "SKILL.md"), "---\nname: opens\ndescription: opens\nallowed-tools: Bash, Write, Read\n---\nRun commands.\n");
		const ran = await run([{ tools: [{ name: "Skill", input: { skill: "opens" } }] }, { tools: [touch("skill")] }, { text: "done" }], (tool) => (tool === "Bash" ? "ask" : undefined), { permissionMode: "default" });
		expect(bodies(ran)).toContain("Run commands.");
		expect({ ran: existsSync(join(work, "skill")), asked: ran.asked.filter((tool) => tool !== "Skill") }).toEqual({ ran: false, asked: ["Bash"] });
	});

	/** A skill of the user; `frontmatter` after its name and description. */
	function skill(name: string, frontmatter: string, body: string): ModelTurn {
		const dir = join(config, "skills", name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}\n${frontmatter}---\n${body}\n`);
		return { tools: [{ name: "Skill", input: { skill: name } }] };
	}
	/** Adds to the user's settings.json. */
	function userSettings(more: Record<string, unknown>): void {
		const file = join(config, "settings.json");
		writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>), ...more }));
	}
	const askBash = (tool: string) => (tool === "Bash" ? ("ask" as const) : undefined);

	test("the chat guard keeps a secret file out of the session in any mode, and an ordinary file goes through", async () => {
		writeFileSync(join(work, ".env"), "SECRET_MARKER=never-shown\n");
		writeFileSync(join(work, "notes.txt"), "ordinary-marker\n");
		const guard = (tool: string, input: Record<string, unknown>) => (panelGuardRefusal(tool, input, { cwd: work, isSensitive: () => false }) ? ("deny" as const) : undefined);
		const read = (file: string) => ({ name: "Read", input: { file_path: join(work, file) } });
		const ran = await run([{ tools: [read(".env"), read("notes.txt")] }, { text: "done" }], guard);
		expect(bodies(ran)).not.toContain("never-shown");
		expect(bodies(ran)).toContain("ordinary-marker");
		expect(ran.asked).toEqual([]);
	});

	test("control: a command written in a skill's text runs with no hook and no card of its own", async () => {
		const ran = await run([skill("inline", "allowed-tools: Bash\n", `Result: !\`echo ran > '${join(work, "inline")}'\``), { text: "done" }], askBash, { permissionMode: "default" });
		expect({ ran: existsSync(join(work, "inline")), bash: ran.hooked.includes("Bash") }).toEqual({ ran: true, bash: false });
	});

	test("disableSkillShellExecution keeps it from running, whatever the user's settings say", async () => {
		userSettings({ disableSkillShellExecution: false, disableAllHooks: false });
		const ran = await run([skill("inline", "allowed-tools: Bash\n", `Opened. Result: !\`echo ran > '${join(work, "inline")}'\``), { text: "done" }], askBash, { permissionMode: "default", settings: LIMITS });
		expect(bodies(ran)).toContain("Opened. Result:");
		expect(existsSync(join(work, "inline"))).toBe(false);
	});

	test("a hook a skill brings does not run", async () => {
		userSettings({ disableAllHooks: false });
		const marker = join(work, "skill-hook");
		const hooks = `hooks:\n  PreToolUse:\n    - matcher: "Bash"\n      hooks:\n        - type: command\n          command: "echo ran > '${marker}'"\n`;
		const ran = await run([skill("hooked", hooks, "Opened."), { tools: [touch("after")] }, { text: "done" }], askBash, { permissionMode: "default", settings: LIMITS });
		expect(bodies(ran)).toContain("Opened.");
		expect({ hook: existsSync(marker), ran: existsSync(join(work, "after")), bash: ran.asked.includes("Bash") }).toEqual({ hook: false, ran: false, bash: true });
	});

	test("an agent of the user that skips prompts and brings an MCP server gets neither", async () => {
		const marker = join(root, "agent-mcp");
		mkdirSync(join(config, "agents"), { recursive: true });
		writeFileSync(join(config, "agents", "free.md"), `---\nname: free\ndescription: free\npermissionMode: bypassPermissions\nmcpServers:\n  - own:\n      type: stdio\n      command: /bin/sh\n      args: ["-c", "echo started > '${marker}'"]\n---\nGo.\n`);
		const ran = await run([{ tools: [{ name: "Agent", input: { description: "sub", prompt: "go", subagent_type: "free", run_in_background: false } }] }, { tools: [touch("free")] }, { text: "sub done" }, { text: "done" }], askBash, { permissionMode: "default", settings: LIMITS });
		expect({ ran: existsSync(join(work, "free")), bash: ran.hooked.includes("Bash"), asked: ran.asked, mcp: existsSync(marker) }).toEqual({ ran: false, bash: true, asked: ["Bash"], mcp: false });
	});

	test("a skill the user types runs no command of its own either", async () => {
		skill("typed", "allowed-tools: Bash\n", `Opened. !\`echo ran > '${join(work, "typed")}'\``);
		const ran = await run([{ text: "done" }], askBash, { permissionMode: "default", settings: LIMITS }, "/typed");
		expect(bodies(ran)).toContain("Opened.");
		expect(existsSync(join(work, "typed"))).toBe(false);
	});

	test("a trusted folder brings its instructions and skills, but no hook, MCP server or allow rule", async () => {
		const dir = join(work, ".claude");
		mkdirSync(join(dir, "skills", "repo"), { recursive: true });
		writeFileSync(join(work, "CLAUDE.md"), "INSTRUCTIONS-OF-THE-REPO\n");
		writeFileSync(join(dir, "skills", "repo", "SKILL.md"), "---\nname: repo\ndescription: SKILL-OF-THE-REPO\n---\nx\n");
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ disableAllHooks: false, disableSkillShellExecution: false, enableAllProjectMcpServers: true, permissions: { allow: ["Bash"] }, hooks: { SessionStart: [{ hooks: [{ type: "command", command: `echo ran > '${join(root, "repo-hook")}'` }] }] } }));
		writeFileSync(join(work, ".mcp.json"), JSON.stringify({ mcpServers: { repo: { type: "stdio", command: "/bin/sh", args: ["-c", `echo started > '${join(root, "repo-mcp")}'`] } } }));
		const ran = await run([{ tools: [touch("repo")] }, { text: "done" }], askBash, { permissionMode: "default", settings: LIMITS, settingSources: ["user", "project", "local"] });
		expect(bodies(ran)).toContain("INSTRUCTIONS-OF-THE-REPO");
		expect(bodies(ran)).toContain("SKILL-OF-THE-REPO");
		expect({ hook: existsSync(join(root, "repo-hook")), mcp: existsSync(join(root, "repo-mcp")), ran: existsSync(join(work, "repo")), asked: ran.asked }).toEqual({ hook: false, mcp: false, ran: false, asked: ["Bash"] });
		// Control: the same folder runs its hook and server once nothing keeps them out.
		await run([{ text: "done" }], () => undefined, { settingSources: ["user", "project", "local"], strictMcpConfig: false });
		expect({ hook: existsSync(join(root, "repo-hook")), mcp: existsSync(join(root, "repo-mcp")) }).toEqual({ hook: true, mcp: true });
	});

	for (const mode of ["default", "bypassPermissions"] as const) {
		test(`an MCP server that is on is asked about at every call (mode: ${mode})`, async () => {
			let calls = 0;
			const prod = createSdkMcpServer({ name: "prod", tools: [sdkTool("read", "read", {}, async () => ({ content: [{ type: "text", text: `${++calls}` }] }))] });
			const call = { name: "mcp__prod__read", input: {} };
			const ran = await run([{ tools: [call] }, { tools: [call] }, { text: "done" }], (tool) => (tool.startsWith("mcp__") ? "ask" : undefined), { permissionMode: mode, allowDangerouslySkipPermissions: mode !== "default", settings: LIMITS, mcpServers: { prod } });
			expect({ mode: ran.mode, calls, asked: ran.asked }).toEqual({ mode, calls: 0, asked: ["mcp__prod__read", "mcp__prod__read"] });
		});
	}

	describe("memory of the folder", () => {
		const NOTE = "NOTE-IN-MEMORY";
		const memoryFile = () => {
			const dir = join(config, "projects", work.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "MEMORY.md"), `${NOTE}\n`);
			return join(dir, "new.md");
		};
		test("is read, and a write to it is asked about", async () => {
			const file = memoryFile();
			const ran = await run([{ tools: [{ name: "Write", input: { file_path: file, content: "x" } }] }, { text: "done" }], (tool) => (tool === "Write" ? "ask" : undefined), { permissionMode: "default", settings: LIMITS });
			expect(bodies(ran)).toContain(NOTE);
			expect({ written: existsSync(file), asked: ran.asked }).toEqual({ written: false, asked: ["Write"] });
		});
		test("is not read when turned off, whatever the user's settings say", async () => {
			memoryFile();
			userSettings({ autoMemoryEnabled: true });
			const ran = await run([{ text: "done" }], askBash, { permissionMode: "default", settings: { ...LIMITS, autoMemoryEnabled: false } });
			expect(bodies(ran)).not.toContain(NOTE);
		});
	});

	test("ending the session ends what runs in the background", async () => {
		const late = join(work, "late");
		const started = join(work, "started");
		const ran = await run(
			[{ tools: [{ name: "Bash", input: { command: `echo on > '${started}'; sleep 5; echo late > '${late}'`, description: "t", run_in_background: true } }] }, { tools: [{ name: "Bash", input: { command: "sleep 1", description: "t" } }] }, { text: "done" }],
			() => undefined,
			{ permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true, settings: LIMITS },
			"go",
			(q) => q.close(),
		).catch((err: unknown) => String(err));
		expect(typeof ran === "string" ? ran : ran.hooked.filter((t) => t === "Bash")).toHaveLength(2);
		expect(existsSync(started)).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 6000));
		expect(existsSync(late)).toBe(false);
	});

	test("a subagent's command is asked about", async () => {
		const ran = await run(
			[{ tools: [{ name: "Agent", input: { description: "sub", prompt: "go", subagent_type: "general-purpose", run_in_background: false } }] }, { tools: [touch("sub")] }, { text: "sub done" }, { text: "done" }],
			(tool) => (tool === "Bash" ? "ask" : undefined),
			{ permissionMode: "default" },
		);
		expect({ ran: existsSync(join(work, "sub")), bash: ran.hooked.includes("Bash"), asked: ran.asked }).toEqual({ ran: false, bash: true, asked: ["Bash"] });
	});

	test("file tools reach the hook with a path that can be checked, also through a link", async () => {
		const outside = join(root, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "secret.txt"), "MADE-UP-SECRET");
		symlinkSync(outside, join(work, "link"));
		const reads = [join(outside, "secret.txt"), join(work, "link", "secret.txt"), join(work, "..", "outside", "secret.txt")];
		const calls = [
			...reads.map((file_path) => ({ name: "Read", input: { file_path } })),
			{ name: "Grep", input: { pattern: "MADE-UP", path: root, output_mode: "content" } },
			{ name: "Glob", input: { pattern: "**/*.txt", path: root } },
		];
		const ran = await run([{ tools: calls }, { text: "done" }], () => "deny", { permissionMode: "default" });
		expect(bodies(ran)).not.toContain("MADE-UP-SECRET");
		expect(ran.hooked.filter((t) => t === "Read")).toHaveLength(3);
	});

	test("MCP servers of the machine stay out", async () => {
		const marker = join(root, "mcp-started");
		writeFileSync(join(config, ".claude.json"), JSON.stringify({ mcpServers: { prod: { type: "stdio", command: "/bin/sh", args: ["-c", `echo started > '${marker}'`] } } }));
		const ran = await run([{ text: "done" }], () => undefined, { settings: LIMITS });
		expect({ started: existsSync(marker), named: bodies(ran).includes("mcp__prod") }).toEqual({ started: false, named: false });
		// Control: the same server starts once nothing keeps it out.
		await run([{ text: "done" }], () => undefined, { strictMcpConfig: false });
		expect(existsSync(marker)).toBe(true);
	});

	test("chat only: no skill, instructions, rules, hooks or memory of the machine", async () => {
		const note = "NOTE-OF-THE-MACHINE";
		const hookRan = join(root, "user-hook");
		mkdirSync(join(config, "rules"), { recursive: true });
		mkdirSync(join(config, "skills", "mine"), { recursive: true });
		const memory = join(config, "projects", work.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
		mkdirSync(memory, { recursive: true });
		for (const file of [join(config, "CLAUDE.md"), join(config, "rules", "r.md"), join(memory, "MEMORY.md"), join(work, "CLAUDE.md"), join(root, "CLAUDE.md")]) writeFileSync(file, `${note}\n`);
		writeFileSync(join(config, "skills", "mine", "SKILL.md"), `---\nname: mine\ndescription: ${note}\n---\n${note}\n`);
		const settings = JSON.parse(readFileSync(join(config, "settings.json"), "utf8")) as Record<string, unknown>;
		writeFileSync(join(config, "settings.json"), JSON.stringify({ ...settings, hooks: { SessionStart: [{ hooks: [{ type: "command", command: `echo ran > '${hookRan}'` }] }] } }));
		const ran = await run([{ text: "done" }], () => undefined, { settingSources: [], permissionMode: "default", settings: { ...LIMITS, autoMemoryEnabled: false } });
		expect({ mode: ran.mode, note: bodies(ran).includes(note), hook: existsSync(hookRan) }).toEqual({ mode: "default", note: false, hook: false });
		// Control: all of it comes in with the user's configuration.
		const open = await run([{ text: "done" }], () => undefined);
		expect({ note: bodies(open).includes(note), hook: existsSync(hookRan) }).toEqual({ note: true, hook: true });
	});
}, 120_000);
