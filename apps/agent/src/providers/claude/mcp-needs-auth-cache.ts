// Claude Code remembers an MCP server that once refused a connection in
// mcp-needs-auth-cache.json of its config folder, then skips that server on
// later runs even when its OAuth sign-in is still good. Before a read-only
// turn reaches the OneDash servers with claude's own sign-in, their entries
// are taken out so claude tries them again. Only that file is touched, only
// the keys named, and nothing fails the turn: a missing or unreadable file
// is left as it is.
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const NEEDS_AUTH_CACHE_FILE = "mcp-needs-auth-cache.json";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Removes the entries of `servers` from the needs-auth cache of the Claude
 * config folder `claudeHome`, written atomically; the other entries stay.
 * Returns the names removed (none when the file is missing, not a JSON
 * object, names none of them, or cannot be written).
 */
export function forgetNeedsAuth(claudeHome: string, servers: readonly string[]): string[] {
	if (servers.length === 0) return [];
	const file = join(claudeHome, NEEDS_AUTH_CACHE_FILE);
	let cache: unknown;
	try {
		cache = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return [];
	}
	if (!isRecord(cache)) return [];
	const removed = servers.filter((name) => Object.hasOwn(cache, name));
	if (removed.length === 0) return [];
	const kept = Object.fromEntries(Object.entries(cache).filter(([key]) => !removed.includes(key)));
	const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		writeFileSync(tmp, JSON.stringify(kept), { mode: 0o600 });
		renameSync(tmp, file);
		return removed;
	} catch {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// The leftover temporary file is harmless; the turn goes on.
		}
		return [];
	}
}
