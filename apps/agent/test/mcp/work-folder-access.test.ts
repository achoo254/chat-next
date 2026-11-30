// The work credentials folder where access is not given or hangs: nothing in
// a folder macOS protects is touched before tunelo may enter it, links
// included; a place that hangs is waited for a bounded time; the status comes
// from a process that is killed in time and never prints a value.
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { ToolTable } from "../../src/mcp/groups.ts";
import { statusInChild } from "../../src/mcp/work-facts/work-credentials-status.ts";
import { setWorkCredentialsFolder } from "../../src/mcp/work-facts/work-credentials-setting.ts";
import { registerWorkCredentialsTools } from "../../src/mcp/work-facts/work-credentials-tools.ts";
import { loadWorkCredentials } from "../../src/mcp/work-facts/work-credentials.ts";
import { WorkFolderRefused, WorkFolderTimeout, inTime, realWorkPath } from "../../src/mcp/work-facts/work-folder-access.ts";
import { OPEN_GATE, gateClosing } from "../support/folder-gates.ts";
import { buildCliBundle } from "../support/mcp-harness.ts";

const posix = process.platform !== "win32";
const TOKEN = ["glpat", "SecretValueOfTheTest11"].join("-");

function folders(): { root: string; config: string; creds: string } {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "tunelo-work-folder-")));
	const config = join(root, "config");
	const creds = join(root, "protected", "creds");
	mkdirSync(config);
	mkdirSync(creds, { recursive: true });
	writeFileSync(join(creds, "work-facts.json"), JSON.stringify({ version: 1, gitlab: { baseUrl: "https://gitlab.example.com", tokenEnv: "T", projects: ["acme/app"] } }));
	writeFileSync(join(creds, "work.env"), `T=${TOKEN}\nAPP_ENV=dev\n`);
	return { root, config, creds };
}

describe.skipIf(!posix)("a folder tunelo may not enter", () => {
	test("is neither set nor read, and the reason says how to allow it", async () => {
		const { root, config, creds } = folders();
		const gate = gateClosing(join(root, "protected"));
		await expect(setWorkCredentialsFolder(config, creds, gate)).rejects.toThrow(/ask for access to this folder, then allow it on the Mac's screen/);
		// A folder that is not there is refused the same way: nothing was looked up.
		await expect(setWorkCredentialsFolder(config, join(root, "protected", "nothing"), gate)).rejects.toThrow(WorkFolderRefused);
		await setWorkCredentialsFolder(config, creds, OPEN_GATE);
		const loaded = await loadWorkCredentials(config, gate);
		expect(loaded).toMatchObject({ ready: false, status: [] });
		expect(loaded.error).toContain("tunelo may not enter it yet");
	});

	test("is not entered through a link outside it, to the folder, a file of it or a clone", async () => {
		const { root, config, creds } = folders();
		const checked: string[] = [];
		const gate = gateClosing(join(root, "protected"), checked);
		symlinkSync(join(root, "protected"), join(root, "shortcut"));
		await expect(realWorkPath(join(root, "shortcut", "creds", "work.env"), gate)).rejects.toThrow(WorkFolderRefused);
		expect(checked.at(-1)).toBe(join(root, "protected"));

		const open = join(root, "open");
		mkdirSync(open);
		writeFileSync(join(open, "work-facts.json"), JSON.stringify({ version: 1, gitlab: { baseUrl: "https://gitlab.example.com", tokenEnv: "T", projects: ["acme/app"] }, localRepos: [join(root, "shortcut")] }));
		symlinkSync(join(creds, "work.env"), join(open, "work.env"));
		await setWorkCredentialsFolder(config, open, OPEN_GATE);
		const loaded = await loadWorkCredentials(config, gate);
		expect(loaded.ready).toBe(false);
		expect(loaded.status.find((s) => s.source === "env files")?.detail).toContain("tunelo may not enter it yet");
		expect(loaded.status.find((s) => s.source.startsWith("local repo"))?.detail).toContain("tunelo may not enter it yet");
	});
});

describe("a place that hangs", () => {
	test("is waited for a bounded time, and not tried again until its first try ends", async () => {
		let tries = 0;
		let answer: (value: string) => void = () => undefined;
		const hang = () => {
			tries++;
			return new Promise<string>((resolve) => (answer = resolve));
		};
		await expect(inTime("/hangs", 20, hang)).rejects.toThrow(WorkFolderTimeout);
		await expect(inTime("/hangs", 20, hang)).rejects.toThrow(WorkFolderTimeout);
		expect(tries).toBe(1);
		expect(await inTime("/other", 20, async () => "ok")).toBe("ok");
		answer("late");
		await new Promise((r) => setTimeout(r, 0));
		expect(await inTime("/hangs", 1_000, async () => "ok")).toBe("ok");
	});
});

describe("the status from another process", () => {
	test("is killed in time while the service goes on", async () => {
		const { config, creds } = folders();
		await setWorkCredentialsFolder(config, creds, OPEN_GATE);
		let ticks = 0;
		const timer = setInterval(() => ticks++, 10);
		// A check that never yields, as a blocked file access does.
		const status = await statusInChild(config, [process.execPath, "-e", "for (;;) {}"], 400);
		clearInterval(timer);
		expect(status).toMatchObject({ folder: creds, ready: false, sources: [] });
		expect(status.error).toContain("did not answer in time");
		expect(ticks).toBeGreaterThan(10);
	});

	test("is not ready when the process prints anything else", async () => {
		const { config, creds } = folders();
		await setWorkCredentialsFolder(config, creds, OPEN_GATE);
		expect(await statusInChild(config, [process.execPath, "-e", "console.log('{}')"])).toMatchObject({ ready: false, error: "the work credentials could not be checked" });
	});

	test("comes from tunelo itself, without any value in what it prints or is started with", async () => {
		const bundle = await buildCliBundle("work-folder-access");
		const { config, creds } = folders();
		await setWorkCredentialsFolder(config, creds, OPEN_GATE);
		const command = [process.execPath, bundle, "work-credentials-status"];
		const status = await statusInChild(config, command);
		expect(status).toEqual({ folder: creds, ready: true, error: "", sources: [{ source: "gitlab", ok: true, detail: "1 project(s)" }] });
		expect(JSON.stringify([status, command])).not.toContain(TOKEN);
	});

	test("is what the MCP tools answer, after a change too", async () => {
		const { config, creds } = folders();
		const asked: string[] = [];
		const table = new ToolTable();
		registerWorkCredentialsTools(table, config, async (dir) => {
			asked.push(dir);
			return { folder: "x", ready: false, error: "not yet", sources: [] };
		});
		expect(JSON.stringify(await table.call("work_credentials_status", undefined))).toContain("not yet");
		await table.call("set_work_credentials_folder", { folder: creds });
		expect(asked).toEqual([config, config]);
	});
});
