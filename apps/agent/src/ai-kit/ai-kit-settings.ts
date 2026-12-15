/**
 * Turns the owner's repository plugins on in one project (ADR 0050): the
 * `enabledPlugins` of `<project>/.claude/settings.local.json`, the project's
 * own local settings, which Claude Code reads over the user's. Every other
 * key stays as it was; the file is written to a temporary file beside it and
 * renamed over it with its mode, only if nobody changed it meanwhile. A file
 * that is not a JSON object, or a link, is never written: the round reports
 * it. `settings.json` (shared through the repository) is never touched.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type SettingsOutcome = "written" | "same" | "broken" | "link" | "skipped";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The local settings file of a project folder. */
export const localSettingsFile = (projectDir: string): string => join(projectDir, ".claude", "settings.local.json");

function readIfAny(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw err;
	}
}

function isLink(path: string): boolean {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw err;
	}
}

/** Whether `key` is on in the project's local settings (a broken or missing file: no). */
export function pluginOnIn(projectDir: string, key: string): boolean {
	try {
		const json: unknown = JSON.parse(readIfAny(localSettingsFile(projectDir)) ?? "");
		return isRecord(json) && isRecord(json.enabledPlugins) && json.enabledPlugins[key] === true;
	} catch {
		return false;
	}
}

/**
 * Sets `on` keys to true and removes `off` keys in the project's
 * `enabledPlugins`. A missing file is made only when a key is to be set; an
 * `enabledPlugins` left empty is removed.
 */
export function changeEnabledPlugins(projectDir: string, on: readonly string[], off: readonly string[]): SettingsOutcome {
	const dir = join(projectDir, ".claude");
	const file = localSettingsFile(projectDir);
	if (isLink(dir) || isLink(file)) return "link";
	for (let attempt = 0; attempt < 2; attempt++) {
		const old = readIfAny(file);
		if (old === undefined && on.length === 0) return "same";
		let settings: Record<string, unknown> = {};
		if (old !== undefined && old.trim() !== "") {
			let parsed: unknown;
			try {
				parsed = JSON.parse(old);
			} catch {
				return "broken";
			}
			if (!isRecord(parsed)) return "broken";
			settings = parsed;
		}
		const raw = settings.enabledPlugins;
		if (raw !== undefined && !isRecord(raw)) return "broken";
		const enabled: Record<string, unknown> = Object.fromEntries(Object.entries(raw ?? {}).filter(([key]) => !off.includes(key)));
		for (const key of on) enabled[key] = true;
		const { enabledPlugins: _old, ...rest } = settings;
		const next: Record<string, unknown> = Object.keys(enabled).length > 0 ? { ...settings, enabledPlugins: enabled } : rest;
		if (JSON.stringify(next) === JSON.stringify(settings) && old !== undefined) return "same";
		const eol = old?.includes("\r\n") ? "\r\n" : "\n";
		const text = `${JSON.stringify(next, null, 2)}\n`.replace(/\n/g, eol);
		mkdirSync(dir, { recursive: true });
		const tmp = join(dir, `.settings.local.json.tunelo-${randomBytes(4).toString("hex")}.tmp`);
		try {
			writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
			if (old !== undefined) chmodSync(tmp, statSync(file).mode & 0o777);
			if (readIfAny(file) === old) {
				renameSync(tmp, file);
				return "written";
			}
		} finally {
			rmSync(tmp, { force: true });
		}
	}
	return "skipped";
}
