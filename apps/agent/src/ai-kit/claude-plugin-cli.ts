/**
 * The installed Claude Code's `plugin` commands the AI kit's checks use, in
 * one place: Claude Code may rename or change them, so a round asks
 * `plugin validate --help` first and falls back to its own checks when the
 * command is not there. Only `validate` runs: it reads the plugin's files and
 * never runs them. `plugin eval` runs the plugin's prompts and scripts as the
 * owner, so the review does not call it (ai-kit-review.ts).
 */
import type { KitRunner } from "./kit-run.ts";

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
