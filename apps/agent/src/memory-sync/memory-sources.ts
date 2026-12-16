/**
 * Where this machine's AI tools keep the memory they write on their own, and
 * the entries found there. A working folder's memory is its git clone's
 * (the `origin` remote as host/owner/name), or the general memory for the
 * home folder; a folder that is neither is not synced, so no fact is filed
 * under the wrong scope.
 *
 * - Claude Code: `*.md` of `<claude home>/projects/<key>/memory/` (the folder
 *   read from the `cwd` its transcripts record) but MEMORY.md and tunelo's
 *   untouched renderings. An edited rendering gives back the lines written
 *   into it by hand (undated), to the topic and scope of its mark
 *   (kb-global.md: by section).
 * - Codex: `~/.codex/memories/*.md`, of the repository its `cwd` names, else general.
 * - Antigravity: each knowledge item of `~/.gemini/antigravity*\/knowledge/`, of
 *   the repository a path of its metadata lies in, else general; an item is
 *   never moved, only skipped once harvested with the same content.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isInside, samePath } from "../accounts/paths.ts";
import type { SyncTopic } from "./kb-memory-client.ts";
import { factOfLine, factsOf, foldTitle, oneLine, parseMemoryFile, readSyncMark, repoOfRemote, untouchedRendering } from "./memory-text.ts";

/** The `origin` remote of the clone holding `dir`; undefined when there is none. */
export type GitRemote = (dir: string) => Promise<string | undefined>;

export const gitOrigin: GitRemote = (dir) =>
	new Promise((resolve) => {
		execFile("git", ["-C", dir, "remote", "get-url", "origin"], { timeout: 5_000, windowsHide: true }, (err, stdout) => resolve(err ? undefined : stdout.trim() || undefined));
	});

/** The repository of `dir` ("" for the home folder); undefined when it has none the server takes. */
export async function repoOfDir(dir: string, home: string, git: GitRemote): Promise<string | undefined> {
	if (samePath(dir, home)) return "";
	const remote = await git(dir);
	return remote === undefined ? undefined : repoOfRemote(remote);
}

export interface ClaudeProject {
	dir: string;
	memoryDir: string;
	target: { kind: "repo"; repo: string } | { kind: "global" };
}

const repoOfProject = (p: ClaudeProject): string => (p.target.kind === "repo" ? p.target.repo : "");

/** The `cwd` a Claude project's newest transcripts record in their first 64 KB. */
function cwdOfClaudeProject(projectDir: string): string | undefined {
	let files: string[];
	try {
		files = readdirSync(projectDir).filter((n) => n.endsWith(".jsonl")).map((n) => join(projectDir, n));
		files = files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs).slice(0, 5);
	} catch {
		return undefined;
	}
	for (const path of files) {
		let head: string;
		try {
			const fd = openSync(path, "r");
			try {
				const buf = Buffer.alloc(64 * 1024);
				head = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString("utf8");
			} finally {
				closeSync(fd);
			}
		} catch {
			continue;
		}
		for (const line of head.split("\n")) {
			if (!line.includes('"cwd"')) continue;
			try {
				const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
				if (typeof cwd === "string" && cwd !== "") return cwd;
			} catch {
				// A line cut by the 64 KB, or not JSON.
			}
		}
	}
	return undefined;
}

/** Each Claude project of `claudeHome` with the working folder its transcripts record and that folder's repository ("" for home). */
async function projectsWithCwd(claudeHome: string, home: string, git: GitRemote): Promise<{ dir: string; cwd: string; repo: string }[]> {
	const root = join(claudeHome, "projects");
	let keys: string[];
	try {
		keys = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
	} catch {
		return [];
	}
	const out: { dir: string; cwd: string; repo: string }[] = [];
	for (const key of keys) {
		const dir = join(root, key);
		const cwd = cwdOfClaudeProject(dir);
		const repo = cwd === undefined ? undefined : await repoOfDir(cwd, home, git);
		if (cwd !== undefined && repo !== undefined) out.push({ dir, cwd, repo });
	}
	return out;
}

export async function claudeProjects(claudeHome: string, home: string, git: GitRemote): Promise<ClaudeProject[]> {
	return (await projectsWithCwd(claudeHome, home, git)).map(({ dir, repo }) => ({ dir, memoryDir: join(dir, "memory"), target: repo === "" ? { kind: "global" } : { kind: "repo", repo } }));
}

/** A folder Claude Code ran in on this machine, with a repository it works on there. */
export interface RepoFolder {
	dir: string;
	/** host/owner/name, lower case. */
	repo: string;
	/**
	 * The repository is a clone directly inside `dir` (a workspace folder
	 * holding several clones), not `dir`'s own: Claude Code started in the
	 * workspace works in it too.
	 */
	workspace?: true;
}

/** The clones directly inside `dir` (no hidden folder, no link), each with its repository. */
async function childClones(dir: string, git: GitRemote): Promise<{ dir: string; repo: string }[]> {
	let names: string[];
	try {
		names = readdirSync(dir, { withFileTypes: true })
			.filter((e) => e.isDirectory() && !e.name.startsWith("."))
			.map((e) => e.name)
			.sort();
	} catch {
		return [];
	}
	const out: { dir: string; repo: string }[] = [];
	for (const name of names) {
		const child = join(dir, name);
		if (!existsSync(join(child, ".git"))) continue;
		const remote = await git(child);
		const repo = remote === undefined ? undefined : repoOfRemote(remote);
		if (repo !== undefined && repo !== "") out.push({ dir: child, repo });
	}
	return out;
}

/** The top folder of the clone holding `dir`: the nearest folder upward with a `.git` entry; undefined when there is none. */
function cloneRoot(dir: string): string | undefined {
	for (let d = dir; ; d = dirname(d)) {
		if (existsSync(join(d, ".git"))) return d;
		if (dirname(d) === d) return undefined;
	}
}

/**
 * The folders Claude Code ran in on this machine (the home folder left out)
 * with the repositories worked on there, each pair once: a clone's own
 * repository, and those of the clones directly inside it (a workspace).
 * A folder inside a clone brings the clone's top folder too: Claude Code
 * started below it still reads the skills of the top folder's `.claude`.
 */
export async function claudeRepoFolders(claudeHome: string, home: string, git: GitRemote): Promise<RepoFolder[]> {
	const out: RepoFolder[] = [];
	const add = (f: RepoFolder): void => {
		if (!out.some((o) => samePath(o.dir, f.dir) && o.repo === f.repo)) out.push(f);
	};
	for (const p of await projectsWithCwd(claudeHome, home, git)) {
		if (p.repo === "") continue;
		add({ dir: p.cwd, repo: p.repo });
		const top = cloneRoot(p.cwd);
		if (top !== undefined && !samePath(top, p.cwd)) add({ dir: top, repo: p.repo });
		for (const c of await childClones(p.cwd, git)) if (c.repo !== p.repo) add({ dir: p.cwd, repo: c.repo, workspace: true });
	}
	return out;
}

/** One topic's facts of an entry. `against`: what they are compared with before sending (the topic, every general topic, every topic). */
export interface HarvestPart {
	topic: string;
	repo: string;
	machine: string;
	facts: string[];
	against: "topic" | "general" | "all";
}

export interface HarvestEntry {
	tool: "claude" | "codex" | "antigravity";
	path: string;
	backupName: string;
	/** Everything the filters look at; the file as read (a file that changed since is not moved). */
	text: string;
	parts: HarvestPart[];
	/** Claude's MEMORY.md, whose lines linking only to the file go once it is sent. */
	index?: string;
	/** A rendering of tunelo's someone edited: moved aside even with no line to send, so the next render writes it again. */
	rendering?: boolean;
	/** An Antigravity item: never moved, remembered as harvested by this hash. */
	itemHash?: string;
}

function markdownFiles(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".md")).map((e) => e.name).sort();
	} catch {
		return [];
	}
}

function readText(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

/** A dated line (`- 2026-12-05: …`) is one tunelo rendered from the memory; the others were written by hand. */
const RENDERED_LINE = /^\s*[-*]\s+\d{4}-\d{2}-\d{2}:/;

/** The lines written by hand into a rendering, as facts. */
const handLines = (lines: readonly string[]): string[] => lines.filter((l) => !RENDERED_LINE.test(l)).map(factOfLine).filter((f) => f !== "");

/** An unmarked memory file: its body as facts, its description alone when the body is empty. */
function plainPart(fields: Record<string, string>, body: string, fallbackTitle: string, repo: string): HarvestPart {
	const description = oneLine(fields.description ?? "");
	const facts = factsOf(body);
	return { topic: description || fields.name || fallbackTitle, repo, machine: "", facts: facts.length > 0 ? facts : factsOf(description), against: "topic" };
}

/** kb-global.md edited: each section's lines to the general topic of its heading, lines before any heading to «Ghi chú chung». */
function globalParts(body: string, topics: readonly SyncTopic[]): HarvestPart[] {
	const general = topics.filter((t) => t.chatId === null && t.repo === "" && t.machine === "");
	const parts = new Map<string, string[]>();
	let section = "Ghi chú chung";
	for (const line of body.split(/\r?\n/)) {
		const heading = /^##\s+(.+?)\s*$/.exec(line)?.[1];
		if (heading !== undefined) section = general.find((t) => foldTitle(t.title) === foldTitle(heading))?.title ?? heading;
		else parts.set(section, [...(parts.get(section) ?? []), ...handLines([line])]);
	}
	return [...parts].filter(([, facts]) => facts.length > 0).map(([topic, facts]) => ({ topic, repo: "", machine: "", facts, against: "general" }));
}

export function claudeEntries(projects: readonly ClaudeProject[], topics: readonly SyncTopic[], titleOf: (id: string) => string | undefined = () => undefined): HarvestEntry[] {
	const byId = new Map(topics.map((t) => [t.id, t]));
	const out: HarvestEntry[] = [];
	for (const project of projects) {
		for (const name of markdownFiles(project.memoryDir)) {
			if (name === "MEMORY.md") continue;
			const path = join(project.memoryDir, name);
			const text = readText(path);
			if (text === undefined) continue;
			const file = parseMemoryFile(text);
			const mark = readSyncMark(file.fields);
			if (mark && untouchedRendering(file)) continue;
			let parts: HarvestPart[];
			if (!mark) parts = [plainPart(file.fields, file.body, name.replace(/\.md$/i, ""), repoOfProject(project))];
			else if (mark.topicId === "global") parts = globalParts(file.body, topics);
			else {
				const held = byId.get(mark.topicId);
				const topic = held?.title ?? titleOf(mark.topicId) ?? file.fields.name ?? "";
				parts = [{ topic, repo: held?.repo ?? mark.repo, machine: held?.machine ?? mark.machine, facts: handLines(file.body.split(/\r?\n/)), against: held ? "topic" : "all" }];
			}
			out.push({ tool: "claude", path, backupName: name, text, parts, index: join(project.memoryDir, "MEMORY.md"), ...(mark ? { rendering: true } : {}) });
		}
	}
	return out;
}

export async function codexEntries(home: string, git: GitRemote): Promise<HarvestEntry[]> {
	const dir = join(home, ".codex", "memories");
	const out: HarvestEntry[] = [];
	for (const name of markdownFiles(dir)) {
		const path = join(dir, name);
		const text = readText(path);
		if (text === undefined) continue;
		const file = parseMemoryFile(text);
		const repo = file.fields.cwd ? await repoOfDir(file.fields.cwd, home, git) : "";
		if (repo !== undefined) out.push({ tool: "codex", path, backupName: `codex-${name}`, text, parts: [plainPart(file.fields, file.body, name.replace(/\.md$/i, ""), repo)] });
	}
	return out;
}

/** File URIs and absolute paths an item's metadata names (at most 20). */
function pathsIn(value: unknown, found: string[] = [], depth = 0): string[] {
	if (found.length >= 20 || depth > 6) return found;
	if (typeof value === "string") {
		const s = value.trim();
		if (s.startsWith("file://")) {
			try {
				found.push(fileURLToPath(s));
			} catch {
				// Not a local file URI.
			}
		} else if (/^(?:[a-zA-Z]:[\\/]|\/)[^\n]{1,400}$/.test(s)) found.push(s);
	} else if (typeof value === "object" && value !== null) for (const v of Object.values(value)) pathsIn(v, found, depth + 1);
	return found;
}

/** An item's repository: the first a named folder lies in; general when it names none or the home only; undefined for another folder. */
async function itemRepo(meta: unknown, home: string, git: GitRemote): Promise<string | undefined> {
	let unknownFolder = false;
	// Antigravity's own files (an item's artifacts) say nothing of the work's folder.
	for (const path of pathsIn(meta).filter((p) => !isInside(p, join(home, ".gemini")))) {
		let dir: string;
		try {
			dir = statSync(path).isDirectory() ? path : dirname(path);
		} catch {
			continue;
		}
		const repo = await repoOfDir(dir, home, git);
		if (repo) return repo;
		if (repo === undefined) unknownFolder = true;
	}
	return unknownFolder ? undefined : "";
}

export async function antigravityEntries(home: string, git: GitRemote, harvested: (path: string, hash: string) => boolean): Promise<HarvestEntry[]> {
	const out: HarvestEntry[] = [];
	for (const root of ["antigravity", "antigravity-ide", "antigravity-cli"].map((d) => join(home, ".gemini", d, "knowledge"))) {
		if (!existsSync(root)) continue;
		let items: string[];
		try {
			items = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
		} catch {
			continue;
		}
		for (const item of items) {
			const dir = join(root, item);
			let meta: Record<string, unknown> = {};
			try {
				meta = JSON.parse(readFileSync(join(dir, "metadata.json"), "utf8")) as Record<string, unknown>;
			} catch {
				// No metadata: the item's Markdown alone.
			}
			const summary = typeof meta.summary === "string" ? meta.summary : "";
			const title = typeof meta.title === "string" ? meta.title : "";
			const bodies = [dir, join(dir, "artifacts")].flatMap((d) => markdownFiles(d).map((n) => parseMemoryFile(readText(join(d, n)) ?? "").body));
			const body = bodies.filter((b) => b !== "").join("\n\n") || summary;
			const text = `${title}\n${summary}\n${body}`;
			const itemHash = createHash("sha256").update(text).digest("hex").slice(0, 32);
			if (oneLine(body) === "" || harvested(dir, itemHash)) continue;
			const repo = await itemRepo(meta, home, git);
			if (repo === undefined) continue;
			const topic = title || oneLine(summary).slice(0, 120) || item;
			out.push({ tool: "antigravity", path: dir, backupName: item, text, itemHash, parts: [{ topic, repo, machine: "", facts: factsOf(body), against: "topic" }] });
		}
	}
	return out;
}
