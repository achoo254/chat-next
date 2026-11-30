// Local clones of the declared GitLab projects, for the reply assistant:
// search with `git grep` (tracked files only, so nothing ignored such as an
// env file) and read one tracked file, only inside a clone whose origin is a
// declared project (work-credentials.ts), never a path the machine counts as
// sensitive, never a secret file by its name (secret-file-names.ts), never
// outside the clone. Each call first checks that tunelo may enter the clone
// and waits for it a bounded time (work-folder-access.ts).
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { ToolRegistrar } from "../groups.ts";
import { attempt } from "../mcp-result.ts";
import { cloneRoot } from "./clone-folder.ts";
import { SECRET_FILE, isSecretProjectPath } from "./secret-file-names.ts";
import type { LocalRepoSource } from "./work-credentials.ts";
import { type FolderGate, inTime, realWorkPath } from "./work-folder-access.ts";

export const LOCAL_REPO_TOOLS = ["local_repo_search", "local_repo_read"] as const;

const MAX_MATCHES = 40;
const MAX_READ_BYTES = 64 * 1024;
const GIT_TIMEOUT_MS = 10_000;
const ACCESS_TIMEOUT_MS = 8_000;
/** One line of `git grep -z -n`: the file, NUL, the line number, NUL, the text. */
const HIT = /([^\0]+?)\0(\d+)\0([^\n]*)\n/g;

function git(dir: string, args: string[]): Promise<{ code: number; out: string }> {
	return new Promise((done) => {
		execFile("git", ["-C", dir, ...args], { timeout: GIT_TIMEOUT_MS, killSignal: "SIGKILL", windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
			const code = err ? (typeof err.code === "number" ? err.code : 2) : 0;
			done({ code, out: String(stdout) });
		});
	});
}

export class LocalRepoReader {
	constructor(
		private readonly repos: readonly LocalRepoSource[],
		private readonly isSensitive: (path: string) => boolean,
		private readonly gate: FolderGate,
	) {}

	projects(): string[] {
		return this.repos.map((r) => r.project);
	}

	/** The clone of `project`: as declared, and its real folder. */
	private async repo(project: string): Promise<{ dir: string; root: string }> {
		const found = this.repos.find((r) => r.project.toLowerCase() === project.trim().toLowerCase());
		if (!found) throw new Error(`no local clone of ${project}; clones: ${this.projects().join(", ")}`);
		const root = await inTime(found.dir, ACCESS_TIMEOUT_MS, () => cloneRoot(found.dir, this.gate));
		if (root === undefined) throw new Error("this clone is not a folder");
		// Only once the folder answered: this check resolves the path on the event loop.
		if (this.isSensitive(root)) throw new Error("this clone is in a folder tunelo keeps private");
		return { dir: found.dir, root };
	}

	/**
	 * Lines of tracked files holding `query` (fixed string, case-insensitive),
	 * as `path:line:text`. The files come first, NUL-separated, so any file
	 * name reads right; lines are then searched in the files kept only.
	 */
	async search(project: string, query: string): Promise<{ matches: string[]; cut: boolean }> {
		const { root } = await this.repo(project);
		const grep = ["grep", "-z", "-I", "-i", "-F", "--no-color"];
		const listed = await git(root, [...grep, "-l", "-e", query, "--", "."]);
		// git grep exits 1 when nothing matched.
		if (listed.code !== 0 && listed.code !== 1) throw new Error("git grep failed in this clone");
		const readable = listed.out.split("\0").filter((file) => file !== "" && !isSecretProjectPath(file));
		const files = readable.slice(0, MAX_MATCHES).filter((file) => !this.isSensitive(resolve(root, file)));
		if (files.length === 0) return { matches: [], cut: readable.length > MAX_MATCHES };
		const found = await git(root, ["--literal-pathspecs", ...grep, "-n", "-e", query, "--", ...files]);
		if (found.code !== 0 && found.code !== 1) throw new Error("git grep failed in this clone");
		const kept = new Set(files);
		const lines = [...found.out.matchAll(HIT)].flatMap(([, file = "", line = "", text = ""]) => (kept.has(file) ? [`${file}:${line}:${text}`] : []));
		return { matches: lines.slice(0, MAX_MATCHES).map((l) => (l.length > 300 ? `${l.slice(0, 300)}…` : l)), cut: lines.length > MAX_MATCHES || readable.length > MAX_MATCHES };
	}

	/** One tracked file of the clone. */
	async read(project: string, path: string): Promise<string> {
		if (isAbsolute(path)) throw new Error("give a path inside the clone");
		if (isSecretProjectPath(path)) throw new Error(SECRET_FILE);
		const { dir, root } = await this.repo(project);
		const full = await inTime(dir, ACCESS_TIMEOUT_MS, () => realWorkPath(resolve(root, path), this.gate));
		const rel = relative(root, full);
		if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error("that path is outside the clone");
		// A link's target counts as much as its name (git's own folder is a secret name too).
		if (isSecretProjectPath(rel)) throw new Error(SECRET_FILE);
		if (this.isSensitive(full)) throw new Error("that file is in a folder tunelo keeps private");
		const tracked = await git(root, ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", rel.split(sep).join("/")]);
		if (tracked.code !== 0) throw new Error("that file is not tracked by git in this clone");
		const text = await inTime(dir, ACCESS_TIMEOUT_MS, async () => ((await stat(full)).isFile() ? readFile(full, "utf8") : undefined));
		if (text === undefined) throw new Error("that path is not a file");
		return text.length > MAX_READ_BYTES ? `${text.slice(0, MAX_READ_BYTES)}\n… (file cut)` : text;
	}
}

export function registerLocalRepoTools(tools: ToolRegistrar, reader: LocalRepoReader): void {
	const known = `Clones of: ${reader.projects().join(", ")}.`;
	tools.registerTool(
		"local_repo_search",
		{
			title: "Search a local clone",
			description: `Lines of tracked files of a local clone holding a text (case-insensitive). Read-only. ${known}`,
			inputSchema: z.object({ project: z.string().min(1).max(200), query: z.string().min(2).max(200) }),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		(args) => attempt(() => reader.search(args.project, args.query)),
	);
	tools.registerTool(
		"local_repo_read",
		{
			title: "Read a file of a local clone",
			description: `One tracked file of a local clone, by its path in the clone. Read-only. ${known}`,
			inputSchema: z.object({ project: z.string().min(1).max(200), path: z.string().min(1).max(500) }),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		(args) => attempt(() => reader.read(args.project, args.path)),
	);
}
