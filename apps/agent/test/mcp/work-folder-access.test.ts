// The work credentials folder where access is not given or hangs: nothing in
// a folder macOS protects is touched before tunelo may enter it, links
// included; a place that hangs is waited for a bounded time; the status comes
// from a process that is killed in time and never prints a value; a run
// goes near nothing that check found unusable.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { MacFolders } from "../../src/safety/mac-folders.ts";
import { ToolTable } from "../../src/mcp/groups.ts";
import { statusInChild } from "../../src/mcp/work-facts/work-credentials-status.ts";
import { setWorkCredentialsFolder } from "../../src/mcp/work-facts/work-credentials-setting.ts";
import { registerWorkCredentialsTools } from "../../src/mcp/work-facts/work-credentials-tools.ts";
import { loadWorkCredentials } from "../../src/mcp/work-facts/work-credentials.ts";
import { MAX_ACCESSES, WorkFolderRefused, WorkFolderTimeout, assertWorkFolder, inTime, realWorkPath, spelledAsProtected } from "../../src/mcp/work-facts/work-folder-access.ts";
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
		expect(loaded.status.find((s) => s.source === "env file work.env")?.detail).toContain("tunelo may not enter it yet");
		expect(loaded.status.find((s) => s.source.startsWith("local repo"))?.detail).toContain("tunelo may not enter it yet");
	});
});

describe.skipIf(!posix)("a folder macOS protects, spelled otherwise", () => {
	const home = "/Users/an";
	test.each([
		["/Users/an/documents/x", "/Users/an/Documents/x"],
		["/users/AN/DESKTOP", "/Users/an/Desktop"],
		["/Users/an/library/mobile documents/com~apple~CloudDocs/Khoá", "/Users/an/Library/Mobile Documents/com~apple~CloudDocs/Khoá"],
		["/Users/an/library/cloudstorage/Drive/a", "/Users/an/Library/CloudStorage/Drive/a"],
		["/volumes/usb/a", "/Volumes/usb/a"],
		["/System/Volumes/Data/Users/an/documents/x", "/Users/an/Documents/x"],
		["/system/volumes/data/users/an/Documents", "/Users/an/Documents"],
		["/Users/an/documents2/x", "/Users/an/documents2/x"],
		["/Users/an/work/Documents", "/Users/an/work/Documents"],
	])("%s is %s", (given, spelled) => expect(spelledAsProtected(given, home)).toBe(spelled));

	test("is refused before it is touched, and entered once it is granted", async () => {
		const saved: Record<string, "granted"> = {};
		const real = new MacFolders({
			platform: "darwin", home: homedir(), saved: () => saved, save: () => undefined, forget: () => undefined,
			fullDiskAccess: () => false, probe: () => Promise.resolve(undefined), onChange: () => undefined, log: () => undefined, isStartupVolume: () => false,
		});
		const { config } = folders();
		// Not there at all: a refusal shows nothing was looked up.
		const typed = join(homedir(), "documents", "tunelo-nothing-here");
		for (const path of [typed, typed.toUpperCase(), `/System/Volumes/Data${typed}`]) {
			expect(() => assertWorkFolder(path, real)).toThrow(WorkFolderRefused);
			await expect(setWorkCredentialsFolder(config, path, real)).rejects.toThrow(WorkFolderRefused);
			// It looks at the folders above the protected one, which only a Mac's disk has under these other spellings.
			if (path === typed || process.platform === "darwin") await expect(realWorkPath(path, real)).rejects.toThrow(WorkFolderRefused);
		}
		saved[join(homedir(), "Documents")] = "granted";
		expect(() => assertWorkFolder(typed, real)).not.toThrow();
	});
});

describe("what a check found unusable", () => {
	test("is left alone by the run that follows: its clones and its env files", async () => {
		const { root, config } = folders();
		const clones = ["good", "bad"].map((name) => {
			const dir = join(root, name);
			execFileSync("git", ["init", "-q", dir]);
			execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://gitlab.example.com/acme/app.git"]);
			return dir;
		});
		const open = join(root, "open");
		mkdirSync(open);
		writeFileSync(join(open, "work-facts.json"), JSON.stringify({ version: 1, gitlab: { baseUrl: "https://gitlab.example.com", tokenEnv: "T", projects: ["acme/app"] }, localRepos: clones }));
		writeFileSync(join(open, "a.env"), `T=${TOKEN}\n`);
		writeFileSync(join(open, "b.env"), "T=another-value-of-the-test\n");
		await setWorkCredentialsFolder(config, open, OPEN_GATE);
		const touched: string[] = [];
		const watching = gateClosing("/nowhere", touched);
		const [good = "", bad = ""] = clones;

		const all = await loadWorkCredentials(config, watching);
		expect(all.sources.localRepos.map((r) => r.dir)).toEqual(clones);
		expect(touched).toContain(bad);

		touched.length = 0;
		const checked = [
			{ source: `local repo ${good}`, ok: true, detail: "" },
			{ source: `local repo ${bad}`, ok: false, detail: "it did not answer in time" },
			{ source: "env file b.env", ok: false, detail: "cannot be read" },
		];
		const run = await loadWorkCredentials(config, watching, checked);
		expect(run.sources.localRepos.map((r) => r.dir)).toEqual([good]);
		expect(run.sources.gitlab?.token).toBe(TOKEN);
		expect(touched.filter((path) => path.startsWith(bad) || path.endsWith("b.env"))).toEqual([]);
		expect(run.status.filter((s) => !s.ok).map((s) => s.source)).toEqual(["env file b.env", `local repo ${bad}`]);

		// A clone the check did not know at all is not entered either.
		touched.length = 0;
		expect((await loadWorkCredentials(config, watching, [])).sources.localRepos).toEqual([]);
		expect(touched.filter((path) => clones.some((dir) => path.startsWith(dir)))).toEqual([]);
	});
});

describe("accesses at the same time", () => {
	test("are few, and one that hangs keeps its slot until it ends", async () => {
		let running = 0;
		let most = 0;
		const ends: (() => void)[] = [];
		const access = () => {
			most = Math.max(most, ++running);
			return new Promise<string>((resolve) => ends.push(() => (running--, resolve("ok"))));
		};
		const tick = () => new Promise((r) => setTimeout(r, 0));
		const many = Array.from({ length: 10 }, (_, i) => inTime(`/many/${i}`, 5_000, access));
		for (let i = 0; i < 10; i++) {
			await tick();
			expect(running).toBeLessThanOrEqual(MAX_ACCESSES);
			ends.shift()?.();
		}
		expect(await Promise.all(many)).toHaveLength(10);
		expect(most).toBe(MAX_ACCESSES);

		// Every slot hangs: another place waits its time, is never started, and starts once a slot ends.
		const hanging = Array.from({ length: MAX_ACCESSES }, (_, i) => inTime(`/stuck/${i}`, 20, access));
		for (const result of await Promise.allSettled(hanging)) expect(result.status).toBe("rejected");
		let started = 0;
		const start = async () => `${++started}`;
		await expect(inTime("/waits", 20, start)).rejects.toThrow(WorkFolderTimeout);
		expect(started).toBe(0);
		const next = inTime("/waits", 5_000, start);
		ends.shift()?.();
		expect(await next).toBe("1");
		for (const end of ends.splice(0)) end();
		await tick();
		await expect(inTime("/throws", 1_000, () => { throw new Error("at once"); })).rejects.toThrow("at once");
		expect(await Promise.all(Array.from({ length: MAX_ACCESSES + 1 }, (_, i) => inTime(`/after/${i}`, 1_000, start)))).toHaveLength(MAX_ACCESSES + 1);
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
