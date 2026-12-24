// A plugin folder for the AI kit's session tools: read into the files kb_kit_propose takes, written from a
// version kb_kit_get gives, and only where a session may name a folder.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { KitDirRefused, MAX_DIR_ENCODED_BYTES, MAX_DIR_FILES, folderRefusal, readPluginDir, withDirArgument, writePluginDir } from "../../src/ai-kit/kit-dir.ts";

const temp = (prefix: string): string => mkdtempSync(join(tmpdir(), `kit-dir-${prefix}-`));

/** A plugin folder named `sample-kit` holding its manifest plus `extra` (path to content). */
function plugin(extra: Record<string, string | Buffer> = {}): string {
	const dir = join(temp("plugin"), "sample-kit");
	const files: Record<string, string | Buffer> = { ".claude-plugin/plugin.json": '{"name":"sample-kit"}', ...extra };
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(join(dir, path, ".."), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
	return dir;
}

const refusal = (dir: string): string => {
	try {
		readPluginDir(dir);
	} catch (err) {
		expect(err).toBeInstanceOf(KitDirRefused);
		return (err as Error).message;
	}
	throw new Error("not refused");
};

describe("reading a plugin folder", () => {
	test("sends valid UTF-8 as utf8 and other bytes as base64, with / paths and the execute bit", () => {
		const dir = plugin({ "skills/deploy/SKILL.md": "# Triển khai\n", "fonts/sample.ttf": Buffer.from([0, 159, 146, 150]), "scripts/run.sh": "#!/bin/sh\n" });
		chmodSync(join(dir, "scripts/run.sh"), 0o755);
		const files = readPluginDir(dir);
		expect(files.map((f) => f.path)).toEqual([".claude-plugin/plugin.json", "fonts/sample.ttf", "scripts/run.sh", "skills/deploy/SKILL.md"]);
		expect(files.find((f) => f.path === "skills/deploy/SKILL.md")).toEqual({ path: "skills/deploy/SKILL.md", content: "# Triển khai\n", encoding: "utf8", executable: false });
		expect(files.find((f) => f.path === "fonts/sample.ttf")).toMatchObject({ encoding: "base64", content: Buffer.from([0, 159, 146, 150]).toString("base64") });
		expect(files.find((f) => f.path === "scripts/run.sh")?.executable).toBe(true);
	});

	test("skips a repository's data and cache leftovers", () => {
		const dir = plugin({ ".git/HEAD": "ref", "__pycache__/a.pyc": "x", "lib/b.pyc": "x", ".DS_Store": "x", "node_modules/m/index.js": "x", "lib/b.py": "print(1)\n" });
		expect(readPluginDir(dir).map((f) => f.path)).toEqual([".claude-plugin/plugin.json", "lib/b.py"]);
	});

	test("refuses a link, an env file, a folder without a manifest, too many files and too many bytes", () => {
		const linked = plugin({ "a.md": "a" });
		symlinkSync(join(linked, "a.md"), join(linked, "b.md"));
		expect(refusal(linked)).toContain("b.md is a link");
		expect(refusal(plugin({ "scripts/.env.local": "TOKEN=x" }))).toContain("env file");
		const bare = temp("bare");
		expect(refusal(bare)).toContain("plugin.json");
		const many = plugin(Object.fromEntries(Array.from({ length: MAX_DIR_FILES }, (_, i) => [`docs/${String(i).padStart(3, "0")}.md`, "x"])));
		expect(refusal(many)).toContain(`more than ${MAX_DIR_FILES} files`);
		const large = plugin({ "a.bin": Buffer.alloc(400 * 1024, 0xff), "b.bin": Buffer.alloc(400 * 1024, 0xff) });
		expect(refusal(large)).toContain(`${MAX_DIR_ENCODED_BYTES / 1024} KiB`);
	});

	test("refuses a file name holding a backslash", () => {
		if (process.platform === "win32") return;
		expect(refusal(plugin({ "odd\\name.md": "x" }))).toContain("cannot hold");
	});
});

describe("writing a version into a folder", () => {
	const files = [
		{ path: ".claude-plugin/plugin.json", content: Buffer.from("{}"), executable: false },
		{ path: "scripts/run.sh", content: Buffer.from("#!/bin/sh\n"), executable: true },
	];

	test("writes into a new folder, scripts executable, and answers the paths", () => {
		const dir = join(temp("write"), "sample-kit");
		expect(writePluginDir(dir, files)).toEqual([".claude-plugin/plugin.json", "scripts/run.sh"]);
		expect(readFileSync(join(dir, "scripts/run.sh"), "utf8")).toBe("#!/bin/sh\n");
		if (process.platform !== "win32") expect(statSync(join(dir, "scripts/run.sh")).mode & 0o100).not.toBe(0);
	});

	test("writes into an empty folder and refuses one already holding files", () => {
		const dir = temp("empty");
		writePluginDir(dir, files);
		expect(() => writePluginDir(dir, files)).toThrow(/not empty/);
	});
});

describe("where a session may name a folder", () => {
	const home = temp("home");
	const configDir = temp("config");
	const session = temp("session");
	const roots = { home, configDir, sessionDir: session, machineDirs: [] as string[], isSensitive: () => false };

	test("inside the session's folder, a trusted or pinned folder, ~/.claude/skills or tunelo's ai-kit folder", () => {
		expect(folderRefusal(join(session, "sample-kit"), roots)).toBeUndefined();
		const pinned = temp("pinned");
		expect(folderRefusal(join(pinned, "sample-kit"), { ...roots, machineDirs: [pinned] })).toBeUndefined();
		// Both sit inside sensitive folders, named on purpose.
		const sensitive = { ...roots, isSensitive: () => true };
		expect(folderRefusal(join(home, ".claude", "skills", "sample-kit"), sensitive)).toBeUndefined();
		expect(folderRefusal(join(configDir, "data", "ai-kit", "sample-kit"), sensitive)).toBeUndefined();
	});

	test("refuses a folder elsewhere, a sensitive one, iCloud's ENV production and a relative path", () => {
		expect(folderRefusal(join(temp("elsewhere"), "sample-kit"), roots)).toContain("outside");
		expect(folderRefusal(join(session, "sample-kit"), { ...roots, isSensitive: () => true })).toContain("sensitive");
		const env = join(home, "Library", "Mobile Documents", "com~apple~CloudDocs", "ENV production", "sample");
		expect(folderRefusal(env, { ...roots, machineDirs: [home] })).toContain("ENV production");
		expect(folderRefusal("/Volumes/ENV-PROD/sample", { ...roots, machineDirs: ["/Volumes"] })).toContain("encrypted env volume");
		expect(folderRefusal("sample-kit", roots)).toContain("absolute");
	});

	test("resolves links first: a link in the session's folder to a folder elsewhere is refused", () => {
		const elsewhere = temp("target");
		symlinkSync(elsewhere, join(session, "linked"));
		expect(folderRefusal(join(session, "linked"), roots)).toContain("outside");
	});
});

describe("the schema a session sees", () => {
	const schema = { type: "object", properties: { name: { type: "string" }, files: { type: "array" } }, required: ["name", "files"] };

	test("kit_propose takes dir and files becomes optional; kit_get takes dir", () => {
		const propose = withDirArgument("kit_propose", schema);
		expect(Object.keys(propose.properties as object)).toEqual(["name", "files", "dir"]);
		expect(propose.required).toEqual(["name"]);
		const get = withDirArgument("kit_get", { type: "object", properties: { name: { type: "string" } }, required: ["name"] });
		expect(Object.keys(get.properties as object)).toEqual(["name", "dir"]);
		expect(get.required).toEqual(["name"]);
	});
});
