/**
 * Moves an older skill folder out of Claude Code's way once a plugin of the
 * owner's marketplace brings a skill of the same name and is enabled (ADR
 * 0050), when the owner turned it on for the machine (`aiKit.replaceSkills`).
 * The folder goes to `<data>/ai-kit/replaced/<day>/<origin>/<name>`: renamed,
 * or across drives copied, checked file by file and only then removed. It is
 * never deleted. Left alone: AgentKit's folders (its install recorded their
 * files, ADR 0047), `synced`, `.venv`, links, anything not a folder, and a
 * name that is not a plain folder name.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { isInside } from "../accounts/paths.ts";
import type { AgentKitInstall } from "../memory-sync/rules-sync.ts";

/** A skill folder's name the move takes: one plain path part. */
export const SKILL_DIR = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** Folders of a skills folder that are never a skill to replace. */
const NOT_SKILLS = new Set(["synced", ".venv"]);

export const replacedRoot = (dataDir: string): string => join(dataDir, "ai-kit", "replaced");

/** The skill folders AgentKit's installs put directly under `skillsDir`, by name. */
export function agentKitSkillNames(installs: readonly AgentKitInstall[], skillsDir: string): Set<string> {
	const out = new Set<string>();
	for (const install of installs) {
		for (const path of Object.keys(install.hashes)) {
			if (!isInside(path, skillsDir)) continue;
			const [first] = relative(skillsDir, path).split(/[\\/]/);
			if (first && first !== "..") out.add(first);
		}
	}
	return out;
}

/** The skill folder names a plugin brings (`<plugin>/skills/<name>/`). */
export function pluginSkillNames(installPath: string): string[] {
	if (installPath === "") return [];
	try {
		return readdirSync(join(installPath, "skills"), { withFileTypes: true })
			.filter((e) => e.isDirectory() && SKILL_DIR.test(e.name))
			.map((e) => e.name)
			.sort();
	} catch {
		return [];
	}
}

type Entry = { kind: "dir" } | { kind: "link"; to: string } | { kind: "file"; sha: string };

/** Every entry under `root` (links not followed), by its path relative to root. */
function treeOf(root: string): Map<string, Entry> {
	const out = new Map<string, Entry>();
	const walk = (dir: string): void => {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, e.name);
			const rel = relative(root, path);
			if (e.isSymbolicLink()) out.set(rel, { kind: "link", to: readlinkSync(path) });
			else if (e.isDirectory()) {
				out.set(rel, { kind: "dir" });
				walk(path);
			} else out.set(rel, { kind: "file", sha: createHash("sha256").update(readFileSync(path)).digest("hex") });
		}
	};
	walk(root);
	return out;
}

function sameTree(a: Map<string, Entry>, b: Map<string, Entry>): boolean {
	if (a.size !== b.size) return false;
	for (const [rel, x] of a) {
		const y = b.get(rel);
		if (!y || JSON.stringify(x) !== JSON.stringify(y)) return false;
	}
	return true;
}

/** Removes a folder already copied and checked, entry by entry: links are removed, never followed. */
function removeCopied(root: string): void {
	for (const e of readdirSync(root, { withFileTypes: true })) {
		const path = join(root, e.name);
		if (e.isDirectory() && !e.isSymbolicLink()) removeCopied(path);
		else unlinkSync(path);
	}
	rmdirSync(root);
}

/** The first free path of `target`, `target-1`, `target-2`, … */
function freePath(target: string): string {
	let to = target;
	for (let n = 1; existsSync(to); n++) to = `${target}-${n}`;
	return to;
}

/** Moves a folder to `target` (or the next free name beside it); across drives: copied, checked, then removed. The path it went to. */
export function moveFolder(source: string, target: string): string {
	const to = freePath(target);
	mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
	try {
		renameSync(source, to);
		return to;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
	}
	cpSync(source, to, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true, preserveTimestamps: true });
	if (!sameTree(treeOf(source), treeOf(to))) throw Object.assign(new Error("the copy differs"), { code: "copy_differs" });
	removeCopied(source);
	return to;
}

export type ReplaceOutcome = "moved" | "absent" | "agentkit" | "kept";

/**
 * Moves `<skillsDir>/<name>` to `<replaced>/<day>/<origin>/<name>` unless it
 * is AgentKit's, a link, not a folder or a name the move does not take.
 */
export function replaceSkill(skillsDir: string, name: string, agentKit: ReadonlySet<string>, replaced: string, day: string, origin: string): ReplaceOutcome {
	if (!SKILL_DIR.test(name) || NOT_SKILLS.has(name)) return "kept";
	const source = join(skillsDir, name);
	let st: ReturnType<typeof lstatSync>;
	try {
		if (lstatSync(skillsDir).isSymbolicLink()) return "kept";
		st = lstatSync(source);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return "absent";
		throw err;
	}
	if (st.isSymbolicLink() || !st.isDirectory()) return "kept";
	if (agentKit.has(name)) return "agentkit";
	moveFolder(source, join(replaced, day, origin, name));
	return "moved";
}

/** A repository as one folder name for the replaced skills of its projects: `repo-<host-owner-name>`. */
export function repoOrigin(repo: string): string {
	return `repo-${repo.toLowerCase().replace(/[^a-z0-9.-]+/g, "-").replace(/^[.-]+|-+$/g, "").slice(0, 120) || "unknown"}`;
}
