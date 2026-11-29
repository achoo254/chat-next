// Claude's needs-auth cache before a read-only turn: only the direct OneDash
// servers' entries leave it, written atomically; a missing or broken file is
// left alone; nothing else in the config folder is read or written; and the
// folder is the one the turn's claude runs with.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { claudeEnv } from "../../src/providers/claude/accounts/account.ts";
import { defaultClaudeHome } from "../../src/providers/claude/accounts/paths.ts";
import { NEEDS_AUTH_CACHE_FILE, forgetNeedsAuth } from "../../src/providers/claude/mcp-needs-auth-cache.ts";

let home: string;
const cacheFile = () => join(home, NEEDS_AUTH_CACHE_FILE);
const readCache = (): unknown => JSON.parse(readFileSync(cacheFile(), "utf8"));

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "needs-auth-"));
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

describe("forgetNeedsAuth", () => {
	test("removes only the named servers' entries and keeps every other", () => {
		writeFileSync(cacheFile(), JSON.stringify({ "dash-prod": { timestamp: 1 }, "dash-admin": { timestamp: 2 }, gitlab: { timestamp: 3 } }));
		writeFileSync(join(home, ".credentials.json"), "untouched");

		expect(forgetNeedsAuth(home, ["dash-prod", "dash-admin", "dash-missing"])).toEqual(["dash-prod", "dash-admin"]);
		expect(readCache()).toEqual({ gitlab: { timestamp: 3 } });
		expect(readFileSync(join(home, ".credentials.json"), "utf8")).toBe("untouched");
		// Written through a temporary file that does not stay behind.
		expect(readdirSync(home).sort()).toEqual([".credentials.json", NEEDS_AUTH_CACHE_FILE]);
	});

	test("leaves the file as it is when it names none of the servers", () => {
		const original = JSON.stringify({ gitlab: { timestamp: 3 } });
		writeFileSync(cacheFile(), original);
		expect(forgetNeedsAuth(home, ["dash-prod"])).toEqual([]);
		expect(readFileSync(cacheFile(), "utf8")).toBe(original);
	});

	test("does nothing and does not fail without a file, with broken JSON, with no object, or with no server", () => {
		expect(forgetNeedsAuth(home, ["dash-prod"])).toEqual([]);
		expect(existsSync(cacheFile())).toBe(false);
		for (const broken of ["{not json", "[\"dash-prod\"]", "null"]) {
			writeFileSync(cacheFile(), broken);
			expect(forgetNeedsAuth(home, ["dash-prod"])).toEqual([]);
			expect(readFileSync(cacheFile(), "utf8")).toBe(broken);
		}
		writeFileSync(cacheFile(), JSON.stringify({ "dash-prod": {} }));
		expect(forgetNeedsAuth(home, [])).toEqual([]);
		expect(readCache()).toEqual({ "dash-prod": {} });
	});

	test("does not fail when the folder does not exist", () => {
		expect(forgetNeedsAuth(join(home, "absent"), ["dash-prod"])).toEqual([]);
	});
});

describe("the config folder of the turn's claude", () => {
	test("is the picked account's folder, else the folder the service runs claude with", () => {
		expect(defaultClaudeHome(claudeEnv(home))).toBe(resolve(home));
		const own = { ...process.env, CLAUDE_CONFIG_DIR: home };
		expect(defaultClaudeHome(own)).toBe(resolve(home));
	});
});
