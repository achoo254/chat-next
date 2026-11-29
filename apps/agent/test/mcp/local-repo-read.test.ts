// Local clones for the reply assistant: a clone counts only when its origin is
// a declared project, search and read reach tracked files inside it only, and
// never a path the machine keeps private.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { LocalRepoReader } from "../../src/mcp/work-facts/local-repo-read-tools.ts";
import { loadWorkCredentials } from "../../src/mcp/work-facts/work-credentials.ts";
import { setWorkCredentialsFolder } from "../../src/mcp/work-facts/work-credentials-setting.ts";

function clone(remote: string): string {
	const dir = mkdtempSync(join(tmpdir(), "tunelo-clone-"));
	execFileSync("git", ["init", "-q", dir]);
	execFileSync("git", ["-C", dir, "remote", "add", "origin", remote]);
	mkdirSync(join(dir, "src"));
	writeFileSync(join(dir, "src", "login.ts"), "export const LOGIN_TIMEOUT = 30;\n");
	writeFileSync(join(dir, "local.env"), "LOGIN_SECRET=1\n");
	execFileSync("git", ["-C", dir, "-c", "core.autocrlf=false", "add", "src/login.ts"]);
	return dir;
}

describe("local clones", () => {
	test("count only when their origin is a declared project", async () => {
		const good = clone("git@gitlab.example.com:acme/app.git");
		const other = clone("git@gitlab.example.com:acme/elsewhere.git");
		const root = mkdtempSync(join(tmpdir(), "tunelo-clone-creds-"));
		const config = join(root, "config");
		const creds = join(root, "creds");
		mkdirSync(config);
		mkdirSync(creds);
		const manifest = { version: 1, gitlab: { baseUrl: "https://gitlab.example.com", tokenEnv: "T", projects: ["acme/app"] }, localRepos: [good, other] };
		writeFileSync(join(creds, "work-facts.json"), JSON.stringify(manifest));
		await setWorkCredentialsFolder(config, creds);
		const loaded = await loadWorkCredentials(config);
		// No GitLab token, yet the clone alone makes the machine ready.
		expect(loaded.ready).toBe(true);
		expect(loaded.sources.localRepos.map((r) => r.project)).toEqual(["acme/app"]);
		expect(loaded.status.find((s) => s.source.endsWith(other))?.detail).toContain("none of the GitLab projects");
	});

	test("search and read tracked files inside the clone only", async () => {
		const dir = clone("https://gitlab.example.com/acme/app.git");
		const reader = new LocalRepoReader([{ dir, project: "acme/app" }], () => false);
		const found = await reader.search("acme/app", "login_timeout");
		expect(found.matches).toEqual(["src/login.ts:1:export const LOGIN_TIMEOUT = 30;"]);
		expect(await reader.search("acme/app", "LOGIN_SECRET")).toEqual({ matches: [], cut: false });
		expect(await reader.read("acme/app", "src/login.ts")).toContain("LOGIN_TIMEOUT");
		await expect(reader.read("acme/app", "local.env")).rejects.toThrow("not tracked");
		await expect(reader.read("acme/app", "../x")).rejects.toThrow();
		await expect(reader.read("acme/other", "src/login.ts")).rejects.toThrow("no local clone");
	});

	test("refuse a clone in a folder the machine keeps private", async () => {
		const dir = clone("https://gitlab.example.com/acme/app.git");
		const reader = new LocalRepoReader([{ dir, project: "acme/app" }], () => true);
		await expect(reader.read("acme/app", "src/login.ts")).rejects.toThrow("keeps private");
	});
});
