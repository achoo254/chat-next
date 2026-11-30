// Local clones for the reply assistant: a clone counts only when its origin is
// a declared project, search and read reach tracked files inside it only, and
// never a path the machine keeps private or a secret file, whatever its name
// or the link to it, and nothing at all where tunelo may not enter.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { LocalRepoReader } from "../../src/mcp/work-facts/local-repo-read-tools.ts";
import { loadWorkCredentials } from "../../src/mcp/work-facts/work-credentials.ts";
import { setWorkCredentialsFolder } from "../../src/mcp/work-facts/work-credentials-setting.ts";
import { OPEN_GATE, gateClosing } from "../support/folder-gates.ts";

function clone(remote: string): string {
	const dir = mkdtempSync(join(tmpdir(), "tunelo-clone-"));
	execFileSync("git", ["init", "-q", dir]);
	execFileSync("git", ["-C", dir, "remote", "add", "origin", remote]);
	mkdirSync(join(dir, "src"));
	writeFileSync(join(dir, "src", "login.ts"), "export const LOGIN_TIMEOUT = 30;\n");
	writeFileSync(join(dir, "local.env"), "LOGIN_SECRET=1\n");
	writeFileSync(join(dir, "untracked.txt"), "LOGIN_SECRET=1\n");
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
		const reader = new LocalRepoReader([{ dir, project: "acme/app" }], () => false, OPEN_GATE);
		const found = await reader.search("acme/app", "login_timeout");
		expect(found.matches).toEqual(["src/login.ts:1:export const LOGIN_TIMEOUT = 30;"]);
		expect(await reader.search("acme/app", "LOGIN_SECRET")).toEqual({ matches: [], cut: false });
		expect(await reader.read("acme/app", "src/login.ts")).toContain("LOGIN_TIMEOUT");
		await expect(reader.read("acme/app", "untracked.txt")).rejects.toThrow("not tracked");
		await expect(reader.read("acme/app", "local.env")).rejects.toThrow("secret file");
		await expect(reader.read("acme/app", "../x")).rejects.toThrow();
		await expect(reader.read("acme/other", "src/login.ts")).rejects.toThrow("no local clone");
	});

	test("refuse a clone in a folder the machine keeps private", async () => {
		const dir = clone("https://gitlab.example.com/acme/app.git");
		const reader = new LocalRepoReader([{ dir, project: "acme/app" }], () => true, OPEN_GATE);
		await expect(reader.read("acme/app", "src/login.ts")).rejects.toThrow("keeps private");
	});

	test("never show a tracked secret file, by its name or through a link, and read any file name right", async () => {
		const dir = clone("https://gitlab.example.com/acme/app.git");
		mkdirSync(join(dir, "deploy"));
		mkdirSync(join(dir, "modules", "credentials", "service"), { recursive: true });
		const files: [string, string][] = [
			[".env.production", "NEEDLE=hidden"],
			[".env.example", "NEEDLE="],
			["deploy/server.key", "needle hidden"],
			["deploy/secrets.yml", "needle: hidden"],
			["deploy/secrets.prod.yaml", "needle: hidden"],
			["modules/credentials/service/login.ts", "const needle = 2;"],
			["modules/credentials/seed.json", '{"needle":"hidden"}'],
			["modules/credentials/token", "needle hidden"],
			["src/crlf.ts", "const needle = 1;\r"],
			// Names Windows does not allow.
			...(process.platform === "win32" ? [] : ([["src/a:9:b.ts", "needle colon"], ["src/new\nline.ts", "needle newline"], ["src/new\n.env", "needle hidden"]] satisfies [string, string][])),
		];
		for (const [name, body] of files) writeFileSync(join(dir, name), `${body}\n`);
		if (process.platform !== "win32") {
			symlinkSync("../.env.production", join(dir, "src", "link.ts"));
			// Source by the link's name, data of a credentials folder by its target; and the other way round.
			symlinkSync("../modules/credentials/seed.json", join(dir, "src", "seed.ts"));
			symlinkSync("../modules/credentials/service/login.ts", join(dir, "src", "secrets.json"));
		}
		execFileSync("git", ["-C", dir, "-c", "core.autocrlf=false", "add", "-A", "-f"]);
		const reader = new LocalRepoReader([{ dir, project: "acme/app" }], () => false, OPEN_GATE);
		const { matches } = await reader.search("acme/app", "needle");
		expect(matches.join("\n")).not.toContain("hidden");
		expect(matches).toEqual(expect.arrayContaining([".env.example:1:NEEDLE=", "modules/credentials/service/login.ts:1:const needle = 2;", "src/crlf.ts:1:const needle = 1;\r"]));
		if (process.platform !== "win32") expect(matches).toEqual(expect.arrayContaining(["src/a:9:b.ts:1:needle colon", "src/new\nline.ts:1:needle newline"]));
		for (const path of [".env.production", "deploy/server.key", "deploy/../.env.production", "deploy/secrets.yml", "deploy/secrets.prod.yaml", "modules/credentials/seed.json", "modules/credentials/token"]) await expect(reader.read("acme/app", path)).rejects.toThrow("secret file");
		if (process.platform !== "win32") for (const path of ["src/link.ts", "src/seed.ts", "src/secrets.json"]) await expect(reader.read("acme/app", path)).rejects.toThrow("secret file");
		expect(await reader.read("acme/app", "modules/credentials/service/login.ts")).toContain("needle = 2");
		expect(await reader.read("acme/app", ".env.example")).toContain("NEEDLE=");
	});

	test.skipIf(process.platform === "win32")("are left alone where tunelo may not enter, a worktree's repository included", async () => {
		const dir = realpathSync(clone("https://gitlab.example.com/acme/app.git"));
		const closed = new LocalRepoReader([{ dir, project: "acme/app" }], () => false, gateClosing(dir));
		await expect(closed.search("acme/app", "login")).rejects.toThrow("tunelo may not enter it yet");
		await expect(closed.read("acme/app", "src/login.ts")).rejects.toThrow("tunelo may not enter it yet");

		execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "x"]);
		const linked = join(realpathSync(mkdtempSync(join(tmpdir(), "tunelo-linked-"))), "wt");
		execFileSync("git", ["-C", dir, "worktree", "add", "-q", linked]);
		const worktree = new LocalRepoReader([{ dir: linked, project: "acme/app" }], () => false, gateClosing(dir));
		await expect(worktree.search("acme/app", "login")).rejects.toThrow("tunelo may not enter it yet");
	});
});
