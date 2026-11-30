// The machine's "work credentials folder": the one folder whose source
// manifest (work-facts.json) and env files the reply assistant's read-only
// work fact tools use. Empty by default: nothing is guessed (no cloud drive
// path, no host). The setting is the folder's path only, in
// `work-credentials.json` of tunelo's config folder, apart from config.json
// like mcp-local-writes.json: `tunelo work-credentials set` and the MCP tool
// write it, the service reads it again at every run. No secret value is ever
// copied here.
import { readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { withFileLock, writePrivateFile } from "@tunelo/client";
import { type FolderGate, WorkFolderRefused, WorkFolderTimeout, assertWorkFolder, inTime, realWorkPath, savedFolderGate } from "./work-folder-access.ts";

export const WORK_CREDENTIALS_FILE = "work-credentials.json";
/** The source manifest inside the folder. */
export const WORK_FACTS_MANIFEST = "work-facts.json";
const MAX_PATH_CHARS = 1024;
const STAT_TIMEOUT_MS = 5_000;

/** The folder set on this machine; "" when none is (or the file cannot be read). */
export function readWorkCredentialsFolder(configDir: string): string {
	try {
		const parsed = JSON.parse(readFileSync(join(configDir, WORK_CREDENTIALS_FILE), "utf8")) as { dir?: unknown };
		return typeof parsed.dir === "string" && isAbsolute(parsed.dir) ? parsed.dir : "";
	} catch {
		return "";
	}
}

/**
 * Sets the folder (an existing directory, as an absolute path) or clears it
 * with ""; returns the path now on disk. Throws with a message for the user
 * on a path that is no directory, or that macOS protects and tunelo may not
 * enter yet (nothing there is touched then).
 */
export async function setWorkCredentialsFolder(configDir: string, folder: string, gate: FolderGate = savedFolderGate(configDir)): Promise<string> {
	const trimmed = folder.trim();
	let dir = "";
	if (trimmed !== "") {
		if (trimmed.length > MAX_PATH_CHARS || /\p{Cc}/u.test(trimmed)) throw new Error("the folder path is not valid");
		dir = resolve(trimmed);
		if (!(await isFolder(dir, gate))) throw new Error(`${dir} is not a folder on this machine`);
	}
	const file = join(configDir, WORK_CREDENTIALS_FILE);
	return withFileLock(`${file}.lock`, async () => {
		writePrivateFile(file, `${JSON.stringify({ dir }, null, 2)}\n`);
		return readWorkCredentialsFolder(configDir);
	});
}

async function isFolder(dir: string, gate: FolderGate): Promise<boolean> {
	assertWorkFolder(dir, gate);
	try {
		return (await inTime(dir, STAT_TIMEOUT_MS, async () => stat(await realWorkPath(dir, gate)))).isDirectory();
	} catch (err) {
		if (err instanceof WorkFolderRefused) throw err;
		if (err instanceof WorkFolderTimeout) throw new Error(`${dir} cannot be checked: ${err.message}`, { cause: err });
		return false;
	}
}
