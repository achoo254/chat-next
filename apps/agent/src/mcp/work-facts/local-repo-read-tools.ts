// Local clones of the declared GitLab projects, for the reply assistant:
// search with `git grep` (tracked files only, so nothing ignored such as an
// env file) and read one tracked file, only inside a clone whose origin is a
// declared project (work-credentials.ts), never a path the machine counts as
// sensitive, never outside the clone.
import { execFile } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { ToolRegistrar } from "../groups.ts";
import { attempt } from "../mcp-result.ts";
import type { LocalRepoSource } from "./work-credentials.ts";

export const LOCAL_REPO_TOOLS = ["local_repo_search", "local_repo_read"] as const;

const MAX_MATCHES = 40;
const MAX_READ_BYTES = 64 * 1024;
const GIT_TIMEOUT_MS = 10_000;

function git(dir: string, args: string[]): Promise<{ code: number; out: string }> {
	return new Promise((done) => {
		execFile("git", ["-C", dir, ...args], { timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
			const code = err ? (typeof err.code === "number" ? err.code : 2) : 0;
			done({ code, out: String(stdout) });
		});
	});
}

export class LocalRepoReader {
	constructor(
		private readonly repos: readonly LocalRepoSource[],
		private readonly isSensitive: (path: string) => boolean,
	) {}

	projects(): string[] {
		return this.repos.map((r) => r.project);
	}

	private repo(project: string): LocalRepoSource {
		const found = this.repos.find((r) => r.project.toLowerCase() === project.trim().toLowerCase());
		if (!found) throw new Error(`no local clone of ${project}; clones: ${this.projects().join(", ")}`);
		if (this.isSensitive(found.dir)) throw new Error("this clone is in a folder tunelo keeps private");
		return found;
	}

	/** Lines of tracked files holding `query` (fixed string, case-insensitive), as `path:line:text`. */
	async search(project: string, query: string): Promise<{ matches: string[]; cut: boolean }> {
		const repo = this.repo(project);
		const run = await git(repo.dir, ["grep", "-n", "-I", "-i", "-F", "--no-color", "-e", query, "--", "."]);
		// git grep exits 1 when nothing matched.
		if (run.code !== 0 && run.code !== 1) throw new Error("git grep failed in this clone");
		const lines = run.out.split("\n").filter((l) => l !== "" && !this.isSensitive(resolve(repo.dir, l.split(":")[0] ?? "")));
		return { matches: lines.slice(0, MAX_MATCHES).map((l) => (l.length > 300 ? `${l.slice(0, 300)}…` : l)), cut: lines.length > MAX_MATCHES };
	}

	/** One tracked file of the clone. */
	async read(project: string, path: string): Promise<string> {
		const repo = this.repo(project);
		if (isAbsolute(path)) throw new Error("give a path inside the clone");
		const root = realpathSync(repo.dir);
		const full = realpathSync(resolve(root, path));
		const rel = relative(root, full);
		if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).includes(".git")) throw new Error("that path is outside the clone");
		if (this.isSensitive(full)) throw new Error("that file is in a folder tunelo keeps private");
		const tracked = await git(root, ["ls-files", "--error-unmatch", "--", rel]);
		if (tracked.code !== 0) throw new Error("that file is not tracked by git in this clone");
		if (!statSync(full).isFile()) throw new Error("that path is not a file");
		const text = readFileSync(full, "utf8");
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
