/**
 * The installed Claude Code's `plugin` commands the AI kit uses, in one
 * place: Claude Code may rename or change them, so a round asks their help
 * first. The review only runs `validate` (or falls back to its own checks
 * when the command is not there): it reads the plugin's files and never runs
 * them. `plugin eval` runs the plugin's prompts and scripts as the owner, so
 * the review does not call it (ai-kit-review.ts). The install round
 * (ai-kit-install.ts) adds, updates and lists marketplaces and installs,
 * updates, enables, disables and removes plugins, always at user scope and
 * never accepting a command a marketplace declares (no `-y`).
 */
import { failureDetail, type KitRunner } from "./kit-run.ts";

export interface PluginValidation {
	ok: boolean;
	/** The validator's errors, with the plugin's folder written as `.`; at most a few. */
	errors: string[];
}

export interface ClaudePluginCli {
	/** Whether the installed Claude Code has `plugin validate`; asked once a round. */
	canValidate(): Promise<boolean>;
	validate(dir: string): Promise<PluginValidation>;
}

const MAX_ERRORS = 10;
const MAX_ERROR_CHARS = 300;
const TIMEOUT_MS = 60_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The errors of `claude plugin validate --json` (the manifest's and each content file's). */
function errorsOf(json: unknown, dir: string): string[] {
	if (!isRecord(json)) return [];
	const reports = [json.manifest, ...(Array.isArray(json.contents) ? json.contents : [])];
	return reports
		.flatMap((r) => (isRecord(r) && Array.isArray(r.errors) ? r.errors.map((e) => ({ file: typeof r.file === "string" ? r.file : "", e })) : []))
		.flatMap(({ file, e }) => (isRecord(e) && typeof e.message === "string" ? [`${file} ${typeof e.path === "string" ? e.path : ""}: ${e.message}`] : []))
		.map((line) => line.split(dir).join(".").slice(0, MAX_ERROR_CHARS))
		.slice(0, MAX_ERRORS);
}

/** The plugin commands of the Claude Code `findBinary` finds; `cwd` is where they run (never the plugin's folder). */
export function claudePluginCli(findBinary: () => Promise<string | null>, run: KitRunner, cwd: string): ClaudePluginCli {
	return {
		async canValidate() {
			const bin = await findBinary();
			if (!bin) return false;
			const r = await run(bin, ["plugin", "validate", "--help"], { cwd, timeoutMs: TIMEOUT_MS });
			return r.code === 0 && r.stdout.includes("validate");
		},
		async validate(dir) {
			const bin = await findBinary();
			if (!bin) return { ok: false, errors: ["claude is not installed"] };
			const r = await run(bin, ["plugin", "validate", "--json", dir], { cwd, timeoutMs: TIMEOUT_MS });
			let json: unknown;
			try {
				json = JSON.parse(r.stdout);
			} catch {
				json = undefined;
			}
			const errors = errorsOf(json, dir);
			if (r.code === 0) return { ok: true, errors: [] };
			return { ok: false, errors: errors.length > 0 ? errors : [`claude plugin validate failed (${r.code === null ? "no exit code" : `exit ${r.code}`})`] };
		},
	};
}

/** A plugin command that failed; `code` is what the machine reports. */
export class PluginCliFailed extends Error {
	/** The command's last lines, cleaned for the log (failureDetail); "" when none. */
	constructor(
		readonly code: string,
		readonly detail = "",
	) {
		super(code);
	}
}

/** A marketplace Claude Code knows, as `plugin marketplace list --json` gives it. */
export interface KnownMarketplace {
	name: string;
	/** The GitHub repository "owner/name" in lower case, from its source; "" for another kind of source. */
	repo: string;
	/** Claude Code's copy of it; "" when not said. */
	installLocation: string;
}

/** One install of a plugin, as `plugin list --json` gives it. */
export interface InstalledPlugin {
	/** name@marketplace */
	id: string;
	name: string;
	marketplace: string;
	version: string;
	scope: string;
	enabled: boolean;
	installPath: string;
}

export interface PluginManager {
	/** Whether Claude Code is installed and has the commands used here; asked once a round. */
	ready(): Promise<"ok" | "claude_missing" | "cli_unsupported">;
	marketplaces(): Promise<KnownMarketplace[]>;
	addMarketplace(repo: string): Promise<void>;
	updateMarketplace(name: string): Promise<void>;
	installed(): Promise<InstalledPlugin[]>;
	install(id: string): Promise<void>;
	update(id: string): Promise<void>;
	enable(id: string): Promise<void>;
	disable(id: string): Promise<void>;
	uninstall(id: string): Promise<void>;
}

const INSTALL_TIMEOUT_MS = 5 * 60_000;

/** "owner/name" in lower case of a GitHub source written as a repository, an https or an ssh URL; "" for anything else. */
export function githubRepoOf(source: string): string {
	const s = source.trim().toLowerCase();
	const m = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)?([a-z0-9][a-z0-9-]*\/[a-z0-9._-]+?)(?:\.git)?\/?$/.exec(s);
	return m?.[1] ?? "";
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** The plugin management commands of the Claude Code `findBinary` finds; `cwd` is where they run. */
export function claudePluginManager(findBinary: () => Promise<string | null>, run: KitRunner, cwd: string): PluginManager {
	let bin: string | null = null;
	const plugin = async (args: readonly string[], code: string, timeoutMs = INSTALL_TIMEOUT_MS) => {
		bin ??= await findBinary();
		if (!bin) throw new PluginCliFailed("claude_missing");
		const r = await run(bin, ["plugin", ...args], { cwd, timeoutMs });
		if (r.code !== 0) throw new PluginCliFailed(r.missing ? "claude_missing" : code, r.missing ? "" : failureDetail(r));
		return r.stdout;
	};
	return {
		async ready() {
			bin = await findBinary();
			if (!bin) return "claude_missing";
			const help = await run(bin, ["plugin", "install", "--help"], { cwd, timeoutMs: TIMEOUT_MS });
			if (help.missing) return "claude_missing";
			return help.code === 0 && help.stdout.includes("--scope") ? "ok" : "cli_unsupported";
		},
		async marketplaces() {
			const json = parseJson(await plugin(["marketplace", "list", "--json"], "marketplace_list_failed", TIMEOUT_MS));
			if (!Array.isArray(json)) throw new PluginCliFailed("marketplace_list_unreadable");
			return json.flatMap((m): KnownMarketplace[] => {
				if (!isRecord(m) || typeof m.name !== "string" || m.name === "") return [];
				const source = typeof m.repo === "string" ? m.repo : typeof m.url === "string" ? m.url : "";
				return [{ name: m.name, repo: githubRepoOf(source), installLocation: typeof m.installLocation === "string" ? m.installLocation : "" }];
			});
		},
		async addMarketplace(repo) {
			await plugin(["marketplace", "add", "--scope", "user", repo], "marketplace_add_failed");
		},
		async updateMarketplace(name) {
			await plugin(["marketplace", "update", name], "marketplace_update_failed");
		},
		async installed() {
			const json = parseJson(await plugin(["list", "--json"], "list_failed", TIMEOUT_MS));
			if (!Array.isArray(json)) throw new PluginCliFailed("list_unreadable");
			return json.flatMap((p): InstalledPlugin[] => {
				if (!isRecord(p) || typeof p.id !== "string") return [];
				const at = p.id.lastIndexOf("@");
				if (at <= 0) return [];
				return [
					{
						id: p.id,
						name: p.id.slice(0, at),
						marketplace: p.id.slice(at + 1),
						version: typeof p.version === "string" ? p.version : "",
						scope: typeof p.scope === "string" ? p.scope : "",
						enabled: p.enabled === true,
						installPath: typeof p.installPath === "string" ? p.installPath : "",
					},
				];
			});
		},
		async install(id) {
			await plugin(["install", "--scope", "user", id], "install_failed");
		},
		async update(id) {
			await plugin(["update", "--scope", "user", id], "update_failed");
		},
		async enable(id) {
			await plugin(["enable", "--scope", "user", id], "enable_failed", TIMEOUT_MS);
		},
		async disable(id) {
			await plugin(["disable", "--scope", "user", id], "disable_failed", TIMEOUT_MS);
		},
		async uninstall(id) {
			await plugin(["uninstall", "--scope", "user", id], "uninstall_failed");
		},
	};
}
