/**
 * Installs the owner's plugins from the owner's marketplace on this machine
 * (ADR 0050), each round, on every machine whose config names the
 * marketplace (`aiKit.marketplace`), publishing or not:
 *
 * - the marketplace is added (`claude plugin marketplace add owner/name`)
 *   when Claude Code does not know it, else brought up to date; its name is
 *   the one Claude Code lists for that repository;
 * - a global plugin is installed and enabled at user scope; a repository
 *   plugin is installed and disabled at user scope, and turned on in
 *   `.claude/settings.local.json` of each working folder of its repository
 *   (ai-kit-settings.ts) that git ignores that file in;
 * - a version different from the marketplace's is updated;
 * - a plugin deleted on the server is uninstalled and its key removed from
 *   every working folder's local settings;
 * - a plugin's `requirements.txt` (at its root, in a skill folder or the
 *   skill's scripts folder) whose content changed is installed with the pip
 *   of the shared skill venv (`<claude home>/skills/.venv`);
 * - with `aiKit.replaceSkills`, older skill folders of the same names are
 *   moved aside once the plugin is enabled (ai-kit-skills.ts).
 *
 * Only plugins of the owner's marketplace that the server lists are touched;
 * another marketplace's plugins never are. A step that fails is recorded as
 * a short code (with the plugin's name) and the round goes on.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import { CallFailed, SyncStopped } from "../memory-sync/kb-memory-client.ts";
import type { RepoFolder } from "../memory-sync/memory-sources.ts";
import { errorCode } from "../memory-sync/memory-files.ts";
import type { AgentKitInstall } from "../memory-sync/rules-sync.ts";
import { gitEnv, safeGitArgs } from "../projects/git.ts";
import { changeEnabledPlugins, pluginOnIn } from "./ai-kit-settings.ts";
import { agentKitSkillNames, pluginSkillNames, replacedRoot, replaceSkill, repoOrigin } from "./ai-kit-skills.ts";
import { type InstalledPlugin, type KnownMarketplace, PluginCliFailed, type PluginManager } from "./claude-plugin-cli.ts";
import { type KitCall, type KitListed, kitList } from "./kit-client.ts";
import { failureDetail, type KitRunner } from "./kit-run.ts";

export interface KitInstallDeps {
	call: KitCall;
	/** The marketplace repository, "owner/name" (checked by the caller). */
	marketplace: string;
	cli: PluginManager;
	run: KitRunner;
	dataDir: string;
	claudeHome: string;
	/** The working folders of repositories on this machine. */
	folders: () => Promise<RepoFolder[]>;
	agentKit: () => AgentKitInstall[];
	replaceSkills: boolean;
	platform?: NodeJS.Platform;
	/** Today as YYYY-MM-DD, for the folder of replaced skills. */
	today?: () => string;
	log: (line: string) => void;
}

export interface KitInstallError {
	code: string;
	plugin?: string;
}

export interface KitInstallResult {
	/** The marketplace's name in Claude Code and how its update went ("ok" or a code); undefined before it is known. */
	marketplace?: { name: string; update: string };
	/** The owner's plugins as the server lists them; undefined when the list could not be read. */
	plugins?: KitListed[];
	/** Every plugin install after the round; undefined when it could not be read. */
	installed?: InstalledPlugin[];
	/** For each repository plugin, the working folders it is on in. */
	enabledIn: Record<string, number>;
	replaced: number;
	errors: KitInstallError[];
}

const PIP_TIMEOUT_MS = 10 * 60_000;
const GIT_TIMEOUT_MS = 15_000;
const MAX_ERRORS = 50;

/** The python of the shared skill venv under `claudeHome`, as the platform lays a venv out. */
export function venvPython(claudeHome: string, platform: NodeJS.Platform = process.platform): string {
	return platform === "win32" ? win32.join(claudeHome, "skills", ".venv", "Scripts", "python.exe") : posix.join(claudeHome, "skills", ".venv", "bin", "python3");
}

interface InstallState {
	/** sha256 of each requirements file pip installed, by `<plugin>/<path in the plugin>`. */
	requirements: Record<string, string>;
}

const stateFile = (dataDir: string): string => join(dataDir, "ai-kit", "install-state.json");

function readState(dataDir: string): InstallState {
	try {
		const raw: unknown = JSON.parse(readFileSync(stateFile(dataDir), "utf8"));
		const req = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>).requirements : undefined;
		const requirements: Record<string, string> = {};
		if (typeof req === "object" && req !== null) for (const [k, v] of Object.entries(req)) if (typeof v === "string") requirements[k] = v;
		return { requirements };
	} catch {
		return { requirements: {} };
	}
}

function writeState(dataDir: string, state: InstallState): void {
	const file = stateFile(dataDir);
	mkdirSync(join(dataDir, "ai-kit"), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
		renameSync(tmp, file);
	} finally {
		rmSync(tmp, { force: true });
	}
}

/** The requirements files of an installed plugin, by their path inside it. */
function requirementFiles(installPath: string): string[] {
	if (installPath === "") return [];
	const candidates = ["requirements.txt", ...pluginSkillNames(installPath).flatMap((s) => [`skills/${s}/requirements.txt`, `skills/${s}/scripts/requirements.txt`])];
	return candidates.filter((rel) => {
		try {
			readFileSync(join(installPath, ...rel.split("/")));
			return true;
		} catch {
			return false;
		}
	});
}

/** The plugins `marketplace.json` of Claude Code's copy of the marketplace offers, name to version. */
function offeredPlugins(market: KnownMarketplace): Map<string, string> | undefined {
	if (market.installLocation === "") return undefined;
	try {
		const raw: unknown = JSON.parse(readFileSync(join(market.installLocation, ".claude-plugin", "marketplace.json"), "utf8"));
		const plugins = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>).plugins : undefined;
		if (!Array.isArray(plugins)) return undefined;
		const out = new Map<string, string>();
		for (const p of plugins) {
			if (typeof p !== "object" || p === null) continue;
			const { name, version } = p as Record<string, unknown>;
			if (typeof name === "string") out.set(name, typeof version === "string" ? version : "");
		}
		return out;
	} catch {
		return undefined;
	}
}

/** What the failed command printed, cleaned for the log; "" for other failures. */
const detailOf = (err: unknown): string => (err instanceof PluginCliFailed ? err.detail : "");

const codeOf = (err: unknown): string => (err instanceof PluginCliFailed ? err.code : err instanceof SyncStopped ? err.code : err instanceof CallFailed ? (err.code ?? "call_failed") : errorCode(err));

type Fail = (code: string, plugin?: string, detail?: string) => void;

/** One install round. Never throws: what failed is in the result's errors. */
export async function installKit(deps: KitInstallDeps): Promise<KitInstallResult> {
	const result: KitInstallResult = { enabledIn: {}, replaced: 0, errors: [] };
	// Only the log gets what a command printed: the machine's report keeps codes.
	const details: string[] = [];
	const fail: Fail = (code, plugin, detail) => {
		if (result.errors.length < MAX_ERRORS) result.errors.push(plugin ? { code, plugin } : { code });
		if (detail && details.length < MAX_ERRORS) details.push(`ai kit: ${code}${plugin ? ` (${plugin})` : ""}: ${detail}`);
	};
	try {
		await installRound(deps, result, fail);
	} catch (err) {
		fail(codeOf(err), undefined, detailOf(err));
	}
	if (result.errors.length > 0) deps.log(`ai kit: install round with errors ${[...new Set(result.errors.map((e) => e.code))].join(", ")}`);
	for (const line of details) deps.log(line);
	return result;
}

async function installRound(deps: KitInstallDeps, result: KitInstallResult, fail: Fail): Promise<void> {
	const { cli } = deps;
	const ready = await cli.ready();
	if (ready !== "ok") return fail(ready);
	const plugins = await kitList(deps.call);
	result.plugins = plugins;

	const repo = deps.marketplace.toLowerCase();
	const find = async () => (await cli.marketplaces()).find((m) => m.repo === repo);
	let market = await find();
	let update = "ok";
	let updateDetail = "";
	if (!market) {
		try {
			await cli.addMarketplace(deps.marketplace);
		} catch (err) {
			update = codeOf(err);
			updateDetail = detailOf(err);
		}
		market = await find();
		if (!market) return fail(update === "ok" ? "marketplace_unknown" : update, undefined, updateDetail);
	} else {
		try {
			await cli.updateMarketplace(market.name);
		} catch (err) {
			// Claude Code's copy stays usable: the round goes on with it.
			update = codeOf(err);
			updateDetail = detailOf(err);
		}
	}
	result.marketplace = { name: market.name, update };
	if (update !== "ok") fail(update, undefined, updateDetail);
	const offered = offeredPlugins(market);
	if (!offered) return fail("marketplace_unreadable");

	const mp = market.name;
	const userInstalls = async () => new Map((await cli.installed()).filter((p) => p.marketplace === mp && p.scope === "user").map((p) => [p.name, p]));
	let installed = await userInstalls();
	const folders = await deps.folders();
	const settingsOk = new Map<string, boolean>();
	/** Whether git ignores the local settings file of the folder: tunelo never adds a file a commit would take. */
	const mayWrite = async (dir: string): Promise<boolean> => {
		let ok = settingsOk.get(dir);
		if (ok === undefined) {
			const r = await deps.run("git", [...safeGitArgs(), "check-ignore", "-q", "--", ".claude/settings.local.json"], { cwd: dir, env: gitEnv(), timeoutMs: GIT_TIMEOUT_MS });
			ok = r.code === 0;
			settingsOk.set(dir, ok);
		}
		return ok;
	};
	const change = (dir: string, on: string[], off: string[], plugin: string): boolean => {
		try {
			const outcome = changeEnabledPlugins(dir, on, off);
			if (outcome === "broken" || outcome === "link" || outcome === "skipped") fail(`settings_${outcome}`, plugin);
			return outcome === "written" || outcome === "same";
		} catch (err) {
			fail(`settings_${errorCode(err)}`, plugin);
			return false;
		}
	};
	const step = async (what: () => Promise<void>, plugin: string): Promise<boolean> => {
		try {
			await what();
			return true;
		} catch (err) {
			fail(codeOf(err), plugin, detailOf(err));
			return false;
		}
	};
	const state = readState(deps.dataDir);
	let stateChanged = false;

	for (const p of plugins) {
		const id = `${p.name}@${mp}`;
		const have = installed.get(p.name);
		if (p.deleted) {
			if (have && !(await step(() => cli.uninstall(id), p.name))) continue;
			for (const f of folders) change(f.dir, [], [id], p.name);
			const kept = Object.entries(state.requirements).filter(([key]) => !key.startsWith(`${p.name}/`));
			if (kept.length !== Object.keys(state.requirements).length) {
				state.requirements = Object.fromEntries(kept);
				stateChanged = true;
			}
			continue;
		}
		const version = offered.get(p.name);
		// Not published into the marketplace yet.
		if (version === undefined) continue;
		if (!have) {
			if (!(await step(() => cli.install(id), p.name))) continue;
		} else if (version !== "" && have.version !== version) {
			await step(() => cli.update(id), p.name);
		}
		const enabled = have ? have.enabled : true;
		if (p.scope === "global" && !enabled) await step(() => cli.enable(id), p.name);
		if (p.scope === "repo") {
			if (enabled) await step(() => cli.disable(id), p.name);
			let count = 0;
			for (const f of folders.filter((f) => f.repo === p.repo)) {
				if (!(await mayWrite(f.dir))) {
					fail("settings_not_ignored", p.name);
					continue;
				}
				if (change(f.dir, [id], [], p.name)) count++;
			}
			result.enabledIn[p.name] = count;
		}
	}

	installed = await userInstalls();
	const all = await cli.installed();
	result.installed = all;

	// Python requirements of the owner's installed plugins.
	const python = venvPython(deps.claudeHome, deps.platform);
	for (const p of plugins.filter((p) => !p.deleted)) {
		const have = installed.get(p.name);
		if (!have) continue;
		for (const rel of requirementFiles(have.installPath)) {
			const file = join(have.installPath, ...rel.split("/"));
			const key = `${p.name}/${rel}`;
			let hash: string;
			try {
				hash = createHash("sha256").update(readFileSync(file)).digest("hex");
			} catch (err) {
				fail(`requirements_${errorCode(err)}`, p.name);
				continue;
			}
			if (state.requirements[key] === hash) continue;
			const r = await deps.run(python, ["-m", "pip", "install", "--disable-pip-version-check", "--no-input", "--quiet", "-r", file], { cwd: have.installPath, timeoutMs: PIP_TIMEOUT_MS });
			if (r.code !== 0) {
				fail(r.missing ? "venv_missing" : "pip_failed", p.name, r.missing ? "" : failureDetail(r));
				continue;
			}
			state.requirements[key] = hash;
			stateChanged = true;
		}
	}
	if (stateChanged) {
		try {
			writeState(deps.dataDir, state);
		} catch (err) {
			fail(`state_${errorCode(err)}`);
		}
	}

	if (deps.replaceSkills) result.replaced = await replaceOldSkills(deps, plugins, installed, folders, mp, fail);
}

/** Moves older skills shadowed by an enabled plugin of the owner's; how many moved. */
async function replaceOldSkills(
	deps: KitInstallDeps,
	plugins: readonly KitListed[],
	installed: ReadonlyMap<string, InstalledPlugin>,
	folders: readonly RepoFolder[],
	mp: string,
	fail: (code: string, plugin?: string) => void,
): Promise<number> {
	const installs = deps.agentKit();
	const replaced = replacedRoot(deps.dataDir);
	const day = (deps.today ?? localDay)();
	const userSkills = join(deps.claudeHome, "skills");
	const userAgentKit = agentKitSkillNames(installs, userSkills);
	let moved = 0;
	const tracked = async (dir: string, name: string): Promise<boolean> => {
		const r = await deps.run("git", [...safeGitArgs(), "ls-files", "--", `.claude/skills/${name}`], { cwd: dir, env: gitEnv(), timeoutMs: GIT_TIMEOUT_MS });
		// A folder the repository holds is the repository's: moving it would change a commit. Unknown counts as held.
		return r.code !== 0 || r.stdout.trim() !== "";
	};
	const move = (skillsDir: string, name: string, agentKit: ReadonlySet<string>, origin: string, plugin: string): void => {
		try {
			if (replaceSkill(skillsDir, name, agentKit, replaced, day, origin) === "moved") {
				moved++;
				deps.log(`ai kit: an older skill folder was moved aside for plugin ${plugin}`);
			}
		} catch (err) {
			fail(`move_${errorCode(err)}`, plugin);
		}
	};
	for (const p of plugins.filter((p) => !p.deleted)) {
		const have = installed.get(p.name);
		if (!have) continue;
		const names = pluginSkillNames(have.installPath);
		if (names.length === 0) continue;
		const id = `${p.name}@${mp}`;
		// A workspace's own skills are not its clones': a repository plugin moves only its clone's.
		const own = folders.filter((f) => f.workspace !== true);
		const inFolders = p.scope === "global" ? (have.enabled ? own : []) : own.filter((f) => f.repo === p.repo && pluginOnIn(f.dir, id));
		if (p.scope === "global" && have.enabled) for (const name of names) move(userSkills, name, userAgentKit, "user", p.name);
		for (const f of inFolders) {
			const skillsDir = join(f.dir, ".claude", "skills");
			const agentKit = agentKitSkillNames(installs, skillsDir);
			for (const name of names) if (existsSync(join(skillsDir, name)) && !(await tracked(f.dir, name))) move(skillsDir, name, agentKit, repoOrigin(f.repo), p.name);
		}
	}
	return moved;
}

const localDay = (): string => new Intl.DateTimeFormat("en-CA").format(Date.now());
