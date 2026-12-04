/**
 * Machine settings for the intel reader, kept in `chat-intel-config.json` in tunelo's
 * data folder (owner-only, written by the owner, never in a repo). Today one setting:
 * `flaggedDir`, where posts that look like a leak of the owner's own data are set
 * aside. Read each time it is needed, so an edit takes effect without a restart.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const CHAT_INTEL_CONFIG_FILE = "chat-intel-config.json";
export const DEFAULT_FLAGGED_DIR = "chat-intel-flagged";

/** The folder for flagged posts: the configured absolute path (a leading `~/` is the home folder), else a folder in the data folder. */
export function flaggedDirOf(dataDir: string): string {
	const fallback = join(dataDir, DEFAULT_FLAGGED_DIR);
	try {
		const raw: unknown = JSON.parse(readFileSync(join(dataDir, CHAT_INTEL_CONFIG_FILE), "utf8"));
		const value = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>).flaggedDir : undefined;
		if (typeof value !== "string" || value.trim() === "") return fallback;
		const path = value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
		return isAbsolute(path) ? path : fallback;
	} catch {
		return fallback;
	}
}
