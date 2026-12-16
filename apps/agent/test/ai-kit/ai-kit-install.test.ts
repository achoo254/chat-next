// Installing the owner's plugins against a fake `claude plugin` and fake git
// and pip, in temporary folders: the marketplace is added, global plugins are
// installed and enabled, repository plugins are turned on only in their
// projects' local settings (other keys kept, broken files left alone), a
// deleted plugin goes with its keys, requirements are installed once per
// content, older skills are moved aside only when the switch is on and the
// plugin is enabled, and the machine's report holds no path.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { describe, expect, test } from "vitest";
import { aiKitOf } from "../../src/config.ts";
import { installKit, type KitInstallDeps, venvPython } from "../../src/ai-kit/ai-kit-install.ts";
import { buildReport, InventoryReporter } from "../../src/ai-kit/ai-kit-inventory.ts";
import { AiKit } from "../../src/ai-kit/ai-kit-round.ts";
import { changeEnabledPlugins } from "../../src/ai-kit/ai-kit-settings.ts";
import { claudePluginManager, githubRepoOf } from "../../src/ai-kit/claude-plugin-cli.ts";
import type { KitTool } from "../../src/ai-kit/kit-client.ts";
import { failureDetail, type KitRunner, type RunResult } from "../../src/ai-kit/kit-run.ts";
import type { AgentKitInstall } from "../../src/memory-sync/rules-sync.ts";

const MARKET_REPO = "Example-Owner/example-market";
const MARKET = "example-market";
const REPO = "github.com/example-owner/example-app";

const json = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", missing: false });
const exit = (code: number, stdout = ""): RunResult => ({ code, stdout, stderr: "", missing: false });

interface Install {
	id: string;
	version: string;
	scope: string;
	enabled: boolean;
	installPath: string;
}

interface Plugin {
	name: string;
	scope: "global" | "repo";
	repo?: string;
	deleted?: boolean;
	version: string;
	skills?: string[];
	requirements?: string;
}

/** A machine: Claude Code with a fake plugin CLI, a home, a data folder, project folders. */
function machine(plugins: Plugin[], opts: { knownMarket?: boolean; ignored?: boolean; pipFails?: boolean } = {}) {
	const root = mkdtempSync(join(tmpdir(), "tunelo-kit-install-"));
	const claudeHome = join(root, "home", ".claude");
	const dataDir = join(root, "data");
	const marketDir = join(root, "market-copy");
	mkdirSync(join(marketDir, ".claude-plugin"), { recursive: true });
	writeFileSync(join(marketDir, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: MARKET, plugins: plugins.filter((p) => !p.deleted).map((p) => ({ name: p.name, version: p.version })) }));
	const markets: { name: string; repo: string; installLocation: string }[] = [{ name: "other-market", repo: "someone/other", installLocation: join(root, "other") }];
	if (opts.knownMarket) markets.push({ name: MARKET, repo: MARKET_REPO, installLocation: marketDir });
	const installs: Install[] = [{ id: "third-tool@other-market", version: "2.0.0", scope: "user", enabled: true, installPath: join(root, "cache", "third") }];
	const commands: string[][] = [];
	const lay = (p: Plugin): string => {
		const dir = join(root, "cache", p.name, p.version);
		for (const s of p.skills ?? []) {
			mkdirSync(join(dir, "skills", s), { recursive: true });
			writeFileSync(join(dir, "skills", s, "SKILL.md"), `---\nname: ${s}\n---\n`);
		}
		mkdirSync(dir, { recursive: true });
		if (p.requirements !== undefined) writeFileSync(join(dir, "requirements.txt"), p.requirements);
		return dir;
	};
	const byId = (id: string) => plugins.find((p) => `${p.name}@${MARKET}` === id);
	const run: KitRunner = async (file, args) => {
		commands.push([file, ...args]);
		if (file === "git") return args.includes("check-ignore") ? exit(opts.ignored === false ? 1 : 0) : ok("");
		if (file.includes(".venv")) return opts.pipFails ? exit(1) : ok();
		const [, ...rest] = args;
		const cmd = rest.filter((a) => !a.startsWith("-") && a !== "user").join(" ");
		const id = rest[rest.length - 1] ?? "";
		if (rest.includes("--help")) return ok("Options:\n  -s, --scope <scope>  Installation scope");
		if (cmd === "marketplace list") return ok(JSON.stringify(markets));
		if (cmd.startsWith("marketplace add")) {
			markets.push({ name: MARKET, repo: MARKET_REPO, installLocation: marketDir });
			return ok();
		}
		if (cmd.startsWith("marketplace update")) return ok();
		if (cmd === "list") return ok(JSON.stringify(installs));
		const p = byId(id);
		const have = installs.find((i) => i.id === id);
		if (rest[0] === "install" && p) {
			installs.push({ id, version: p.version, scope: "user", enabled: true, installPath: lay(p) });
			return ok();
		}
		if (rest[0] === "update" && p && have) {
			Object.assign(have, { version: p.version, installPath: lay(p) });
			return ok();
		}
		if ((rest[0] === "enable" || rest[0] === "disable") && have) {
			have.enabled = rest[0] === "enable";
			return ok();
		}
		if (rest[0] === "uninstall" && have) {
			installs.splice(installs.indexOf(have), 1);
			return ok();
		}
		return exit(1);
	};
	const projects = { app: join(root, "work", "example-app"), other: join(root, "work", "unrelated") };
	for (const dir of Object.values(projects)) mkdirSync(dir, { recursive: true });
	const calls: { tool: KitTool; args: Record<string, unknown> }[] = [];
	const call = async (tool: KitTool, args: Record<string, unknown>): Promise<CallToolResult> => {
		calls.push({ tool, args });
		if (tool === "kit_list") return json({ plugins: plugins.map((p) => ({ name: p.name, scope: p.scope, repo: p.repo ?? "", description: "", deleted: p.deleted === true, pending: 0 })) });
		if (tool === "kit_review_queue") return json({ proposals: [] });
		return json({ ok: true });
	};
	const agentKit: AgentKitInstall[] = [];
	const deps = (over: Partial<KitInstallDeps> = {}): KitInstallDeps => ({
		call,
		marketplace: MARKET_REPO,
		cli: claudePluginManager(async () => "claude", run, root),
		run,
		dataDir,
		claudeHome,
		folders: async () => [
			{ dir: projects.app, repo: REPO },
			{ dir: projects.other, repo: "github.com/example-owner/unrelated" },
		],
		agentKit: () => agentKit,
		replaceSkills: false,
		today: () => "2026-12-15",
		log: () => {},
		...over,
	});
	const settingsOf = (dir: string): unknown => JSON.parse(readFileSync(join(dir, ".claude", "settings.local.json"), "utf8"));
	return { root, claudeHome, dataDir, installs, commands, calls, projects, agentKit, deps, settingsOf, run, call };
}

const pluginCommands = (commands: string[][], verb: string) => commands.filter((c) => c[0] === "claude" && c[2] === verb && !c.includes("--help"));

describe("installing the owner's plugins", () => {
	test("adds the marketplace, installs and enables a global plugin at user scope, never touching another marketplace's plugin", async () => {
		const m = machine([{ name: "alpha-kit", scope: "global", version: "1.0.0" }]);
		const r = await installKit(m.deps());
		expect(r.errors).toEqual([]);
		expect(r.marketplace).toEqual({ name: MARKET, update: "ok" });
		expect(pluginCommands(m.commands, "marketplace")[1]).toEqual(["claude", "plugin", "marketplace", "add", "--scope", "user", MARKET_REPO]);
		expect(pluginCommands(m.commands, "install")).toEqual([["claude", "plugin", "install", "--scope", "user", `alpha-kit@${MARKET}`]]);
		expect(m.installs.find((i) => i.id === `alpha-kit@${MARKET}`)?.enabled).toBe(true);
		expect(m.commands.some((c) => c.some((a) => a.includes("third-tool")))).toBe(false);
	});

	test("updates the marketplace it knows and a plugin whose version differs", async () => {
		const m = machine([{ name: "alpha-kit", scope: "global", version: "1.1.0" }], { knownMarket: true });
		m.installs.push({ id: `alpha-kit@${MARKET}`, version: "1.0.0", scope: "user", enabled: true, installPath: "" });
		await installKit(m.deps());
		expect(pluginCommands(m.commands, "marketplace").some((c) => c[3] === "update" && c[4] === MARKET)).toBe(true);
		expect(pluginCommands(m.commands, "update")).toEqual([["claude", "plugin", "update", "--scope", "user", `alpha-kit@${MARKET}`]]);
		expect(pluginCommands(m.commands, "install")).toEqual([]);
	});

	test("a repository plugin is off at user scope and on in its project's local settings, other keys kept", async () => {
		const m = machine([{ name: "app-kit", scope: "repo", repo: REPO, version: "1.0.0" }]);
		mkdirSync(join(m.projects.app, ".claude"));
		writeFileSync(join(m.projects.app, ".claude", "settings.local.json"), JSON.stringify({ permissions: { allow: ["Bash(ls)"] }, enabledPlugins: { "third-tool@other-market": false } }));
		const r = await installKit(m.deps());
		expect(r.errors).toEqual([]);
		expect(m.installs.find((i) => i.id === `app-kit@${MARKET}`)?.enabled).toBe(false);
		expect(m.settingsOf(m.projects.app)).toEqual({ permissions: { allow: ["Bash(ls)"] }, enabledPlugins: { "third-tool@other-market": false, [`app-kit@${MARKET}`]: true } });
		expect(existsSync(join(m.projects.other, ".claude", "settings.local.json"))).toBe(false);
		expect(existsSync(join(m.projects.app, ".claude", "settings.json"))).toBe(false);
		expect(r.enabledIn["app-kit"]).toBe(1);
	});

	test("a broken settings file is not written and the error is recorded", async () => {
		const m = machine([{ name: "app-kit", scope: "repo", repo: REPO, version: "1.0.0" }]);
		mkdirSync(join(m.projects.app, ".claude"));
		writeFileSync(join(m.projects.app, ".claude", "settings.local.json"), "{ not json");
		const r = await installKit(m.deps());
		expect(readFileSync(join(m.projects.app, ".claude", "settings.local.json"), "utf8")).toBe("{ not json");
		expect(r.errors).toContainEqual({ code: "settings_broken", plugin: "app-kit" });
	});

	test("a settings file git does not ignore is not written", async () => {
		const m = machine([{ name: "app-kit", scope: "repo", repo: REPO, version: "1.0.0" }], { ignored: false });
		const r = await installKit(m.deps());
		expect(existsSync(join(m.projects.app, ".claude", "settings.local.json"))).toBe(false);
		expect(r.errors).toContainEqual({ code: "settings_not_ignored", plugin: "app-kit" });
	});

	test("a plugin deleted on the server is uninstalled and its key removed, other keys kept", async () => {
		const m = machine([{ name: "old-kit", scope: "repo", repo: REPO, version: "1.0.0", deleted: true }], { knownMarket: true });
		m.installs.push({ id: `old-kit@${MARKET}`, version: "1.0.0", scope: "user", enabled: false, installPath: "" });
		mkdirSync(join(m.projects.app, ".claude"));
		writeFileSync(join(m.projects.app, ".claude", "settings.local.json"), JSON.stringify({ model: "x", enabledPlugins: { [`old-kit@${MARKET}`]: true, "keep@other-market": true } }));
		await installKit(m.deps());
		expect(pluginCommands(m.commands, "uninstall")).toEqual([["claude", "plugin", "uninstall", "--scope", "user", `old-kit@${MARKET}`]]);
		expect(m.settingsOf(m.projects.app)).toEqual({ model: "x", enabledPlugins: { "keep@other-market": true } });
	});

	test("requirements are installed with the shared venv's pip once per content; a failure is recorded", async () => {
		const m = machine([{ name: "py-kit", scope: "global", version: "1.0.0", requirements: "requests==2.0\n" }]);
		await installKit(m.deps());
		await installKit(m.deps());
		const pip = m.commands.filter((c) => c[0] === venvPython(m.claudeHome));
		expect(pip).toHaveLength(1);
		expect(pip[0]?.slice(1, 4)).toEqual(["-m", "pip", "install"]);
		const failing = machine([{ name: "py-kit", scope: "global", version: "1.0.0", requirements: "x\n" }], { pipFails: true });
		const r = await installKit(failing.deps());
		expect(r.errors).toContainEqual({ code: "pip_failed", plugin: "py-kit" });
	});

	test("the venv's python follows the platform's layout", () => {
		expect(venvPython("C:\\Users\\example\\.claude", "win32")).toBe("C:\\Users\\example\\.claude\\skills\\.venv\\Scripts\\python.exe");
		expect(venvPython("/home/example/.claude", "linux")).toBe("/home/example/.claude/skills/.venv/bin/python3");
	});

	test("nothing is installed when Claude Code lacks the commands", async () => {
		const m = machine([{ name: "alpha-kit", scope: "global", version: "1.0.0" }]);
		const r = await installKit(m.deps({ cli: claudePluginManager(async () => null, m.run, m.root) }));
		expect(r.errors).toEqual([{ code: "claude_missing" }]);
		expect(m.commands).toEqual([]);
	});
});

describe("replacing older skills", () => {
	const skill = (dir: string, name: string) => {
		mkdirSync(join(dir, name), { recursive: true });
		writeFileSync(join(dir, name, "SKILL.md"), "old\n");
	};

	test("stay where they are while the switch is off", async () => {
		const m = machine([{ name: "alpha-kit", scope: "global", version: "1.0.0", skills: ["deploy"] }]);
		skill(join(m.claudeHome, "skills"), "deploy");
		const r = await installKit(m.deps());
		expect(r.replaced).toBe(0);
		expect(existsSync(join(m.claudeHome, "skills", "deploy", "SKILL.md"))).toBe(true);
	});

	test("move aside once the plugin is enabled; AgentKit's, links, synced and .venv are left", async () => {
		const m = machine([{ name: "alpha-kit", scope: "global", version: "1.0.0", skills: ["deploy", "kit-owned", "linked", "synced", ".venv"] }]);
		const skills = join(m.claudeHome, "skills");
		for (const n of ["deploy", "kit-owned", "synced"]) skill(skills, n);
		skill(m.root, "elsewhere");
		symlinkSync(join(m.root, "elsewhere"), join(skills, "linked"), "dir");
		m.agentKit.push({ runtime: "claude-code", kit: "example", version: "1.0.0", hashes: { [join(skills, "kit-owned", "SKILL.md")]: "a".repeat(64) } });
		const r = await installKit(m.deps({ replaceSkills: true }));
		expect(r.replaced).toBe(1);
		expect(existsSync(join(skills, "deploy"))).toBe(false);
		expect(readFileSync(join(m.dataDir, "ai-kit", "replaced", "2026-12-15", "user", "deploy", "SKILL.md"), "utf8")).toBe("old\n");
		expect(existsSync(join(skills, "kit-owned", "SKILL.md"))).toBe(true);
		expect(existsSync(join(skills, "synced", "SKILL.md"))).toBe(true);
		expect(lstatSync(join(skills, "linked")).isSymbolicLink()).toBe(true);
	});

	test("are kept while the plugin is disabled", async () => {
		const m = machine([{ name: "alpha-kit", scope: "global", version: "1.0.0", skills: ["deploy"] }], { knownMarket: true });
		await installKit(m.deps());
		const installed = m.installs.find((i) => i.id === `alpha-kit@${MARKET}`);
		if (!installed) throw new Error("not installed");
		installed.enabled = false;
		// The fake CLI enables it again each round; a plugin that stays off is one whose enable fails.
		const run: KitRunner = (file, args, o) => (args[1] === "enable" ? Promise.resolve(exit(1)) : m.run(file, args, o));
		skill(join(m.claudeHome, "skills"), "deploy");
		const r = await installKit(m.deps({ replaceSkills: true, cli: claudePluginManager(async () => "claude", run, m.root) }));
		expect(r.replaced).toBe(0);
		expect(existsSync(join(m.claudeHome, "skills", "deploy"))).toBe(true);
	});

	test("a repository plugin's skill moves only in the project it is on in", async () => {
		const m = machine([{ name: "app-kit", scope: "repo", repo: REPO, version: "1.0.0", skills: ["deploy"] }]);
		for (const dir of [join(m.projects.app, ".claude", "skills"), join(m.projects.other, ".claude", "skills"), join(m.claudeHome, "skills")]) skill(dir, "deploy");
		const r = await installKit(m.deps({ replaceSkills: true }));
		expect(r.replaced).toBe(1);
		expect(existsSync(join(m.projects.app, ".claude", "skills", "deploy"))).toBe(false);
		expect(existsSync(join(m.projects.other, ".claude", "skills", "deploy"))).toBe(true);
		expect(existsSync(join(m.claudeHome, "skills", "deploy"))).toBe(true);
	});

	test("a repository plugin is enabled in a workspace holding its clone, and the workspace's own skills stay", async () => {
		const m = machine([{ name: "app-kit", scope: "repo", repo: REPO, version: "1.0.0", skills: ["deploy"] }]);
		const workspace = join(m.root, "work");
		skill(join(workspace, ".claude", "skills"), "deploy");
		const folders = async () => [
			{ dir: m.projects.app, repo: REPO },
			{ dir: workspace, repo: "github.com/example-owner/workspace" },
			{ dir: workspace, repo: REPO, workspace: true as const },
		];
		const r = await installKit(m.deps({ folders, replaceSkills: true }));
		expect(r.enabledIn["app-kit"]).toBe(2);
		expect(m.settingsOf(workspace)).toEqual({ enabledPlugins: { [`app-kit@${MARKET}`]: true } });
		expect(existsSync(join(workspace, ".claude", "skills", "deploy"))).toBe(true);
	});
});

describe("local settings", () => {
	test("removing a key from a missing file makes no file", () => {
		const dir = mkdtempSync(join(tmpdir(), "tunelo-kit-settings-"));
		expect(changeEnabledPlugins(dir, [], ["a@b"])).toBe("same");
		expect(existsSync(join(dir, ".claude"))).toBe(false);
	});

	test("a non-object enabledPlugins is broken", () => {
		const dir = mkdtempSync(join(tmpdir(), "tunelo-kit-settings-"));
		mkdirSync(join(dir, ".claude"));
		writeFileSync(join(dir, ".claude", "settings.local.json"), '{"enabledPlugins": []}');
		expect(changeEnabledPlugins(dir, ["a@b"], [])).toBe("broken");
	});
});

describe("the machine's report", () => {
	test("holds names, versions and codes, never a path", async () => {
		const m = machine([{ name: "alpha-kit", scope: "global", version: "1.0.0" }]);
		const install = await installKit(m.deps());
		install.installed?.push({ id: "/abs/path@other-market", name: "/abs/path", marketplace: "other-market", version: "1.0.0", scope: "user", enabled: true, installPath: "/abs" });
		const report = buildReport({ tunelo: "1.2.3", claudeHome: m.claudeHome, install, agentKit: [], errors: { publish: "push_failed" } });
		const text = JSON.stringify(report);
		expect(text).not.toContain(m.root);
		expect(text).not.toContain("/abs");
		expect(report.plugins).toEqual([{ name: "alpha-kit", scope: "global", version: "1.0.0", installed: true, enabled: true }]);
		expect(report.third_party).toEqual([{ name: "third-tool", marketplace: "other-market", version: "2.0.0" }]);
		expect(report.errors).toEqual({ publish: "push_failed" });
	});

	test("is sent when it changes, else once an hour", async () => {
		const sent: unknown[] = [];
		let now = 0;
		const reporter = new InventoryReporter(async (_tool, args) => {
			sent.push(args);
			return json({ ok: true });
		}, () => now);
		expect(await reporter.send("pc-1", { a: 1 }, () => {})).toBe(true);
		now = 10 * 60_000;
		expect(await reporter.send("pc-1", { a: 1 }, () => {})).toBe(false);
		expect(await reporter.send("pc-1", { a: 2 }, () => {})).toBe(true);
		now = 80 * 60_000;
		expect(await reporter.send("pc-1", { a: 2 }, () => {})).toBe(true);
		expect(sent).toHaveLength(3);
	});
});

describe("the round", () => {
	const round = (m: ReturnType<typeof machine>, aiKit: unknown) =>
		new AiKit({
			enabled: () => true,
			settings: () => aiKitOf({ aiKit: aiKit as never }),
			machine: () => "pc-1",
			call: m.call,
			dataDir: m.dataDir,
			names: { home: "/home/example", user: "example", host: "example-host" },
			findClaude: async () => "claude",
			ai: async () => undefined,
			jevKey: async () => undefined,
			run: m.run,
			claudeHome: m.claudeHome,
			home: join(m.root, "home"),
			version: "1.2.3",
			git: async () => undefined,
			log: () => {},
		});

	test("installs nothing without a marketplace, yet reports", async () => {
		const m = machine([{ name: "alpha-kit", scope: "global", version: "1.0.0" }]);
		await round(m, undefined).round(new AbortController().signal);
		expect(m.commands).toEqual([]);
		expect(m.calls.map((c) => c.tool)).toEqual(["kit_machine_report"]);
	});

	test("installs without publishing when publish is false", async () => {
		const m = machine([{ name: "alpha-kit", scope: "global", version: "1.0.0" }]);
		await round(m, { marketplace: MARKET_REPO, publish: false }).round(new AbortController().signal);
		expect(m.calls.some((c) => c.tool === "kit_publish_claim")).toBe(false);
		expect(pluginCommands(m.commands, "install")).toHaveLength(1);
		const report = m.calls.find((c) => c.tool === "kit_machine_report")?.args.report as Record<string, unknown>;
		expect(report.marketplace).toEqual({ name: MARKET, update: "ok" });
	});
});

describe("settings", () => {
	test("aiKit: publish follows the marketplace unless false; replacing skills is off unless true", () => {
		expect(aiKitOf({})).toEqual({ marketplace: undefined, publish: false, replaceSkills: false });
		expect(aiKitOf({ aiKit: { marketplace: " owner/market " } })).toEqual({ marketplace: "owner/market", publish: true, replaceSkills: false });
		expect(aiKitOf({ aiKit: { marketplace: "owner/market", publish: false, replaceSkills: true } })).toEqual({ marketplace: "owner/market", publish: false, replaceSkills: true });
		expect(aiKitOf({ aiKit: { marketplace: "owner/market", replaceSkills: "yes" } as never })).toEqual({ marketplace: "owner/market", publish: true, replaceSkills: false });
	});

	test("a GitHub source is read as owner/name", () => {
		expect(githubRepoOf("Example-Owner/Example-Market")).toBe("example-owner/example-market");
		expect(githubRepoOf("https://github.com/example-owner/market.git")).toBe("example-owner/market");
		expect(githubRepoOf("git@github.com:example-owner/market.git")).toBe("example-owner/market");
		expect(githubRepoOf("https://gitlab.example/a/b")).toBe("");
	});
});

describe("what a failed command leaves in the log", () => {
	test("a failed marketplace add logs its last lines, cleaned, and the report keeps only the code", async () => {
		const m = machine([{ name: "alpha-kit", scope: "global", version: "1.0.0" }]);
		const lines: string[] = [];
		// A made-up password in the clone URL: the log must not keep it.
		const stderr = "Adding marketplace…\nCloning https://user:pa55word@github.com/example-owner/example-market.git\nfatal: Authentication failed\n"; // secret-approved
		const run: KitRunner = async (file, args, opts) => (args.includes("add") ? { code: 1, stdout: "", stderr, missing: false } : m.run(file, args, opts));
		const result = await installKit(m.deps({ cli: claudePluginManager(async () => "claude", run, m.root), log: (l) => lines.push(l) }));
		expect(result.errors).toEqual([{ code: "marketplace_add_failed" }]);
		expect(lines).toEqual([
			"ai kit: install round with errors marketplace_add_failed",
			"ai kit: marketplace_add_failed: Adding marketplace… | Cloning https://github.com/example-owner/example-market.git | fatal: Authentication failed",
		]);
	});

	test("the detail hides secrets and the home folder, keeps the last lines and stays short", () => {
		const home = homedir();
		const token = `ghp_${"a1B2c3D4e5".repeat(4)}`;
		const detail = failureDetail({ stdout: "", stderr: `one\ntwo\nthree\nfour in ${home}/work\n${token}\n${"x".repeat(900)}` });
		expect(detail).not.toContain("one");
		expect(detail).not.toContain(token);
		expect(detail).not.toContain(home);
		expect(detail).toContain("four in ~/work");
		expect(Buffer.byteLength(detail, "utf8")).toBeLessThanOrEqual(400);
		expect(failureDetail({ stdout: "only output", stderr: "  " })).toBe("only output");
		expect(failureDetail({ stdout: "", stderr: "" })).toBe("");
	});
});
