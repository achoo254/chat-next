// The folder of a local clone, checked before git runs in it: a place tunelo
// may enter, and so is the repository git reads for it. `.git` in a linked
// worktree is a file naming a repository elsewhere, which may lie in a folder
// macOS protects.
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type FolderGate, realWorkPath } from "./work-folder-access.ts";

/** The real folder of the clone at `dir`; undefined when it is no folder. Throws WorkFolderRefused where tunelo may not go. */
export async function cloneRoot(dir: string, gate: FolderGate): Promise<string | undefined> {
	const root = await realWorkPath(dir, gate);
	if (!(await stat(root)).isDirectory()) return undefined;
	if (!gate.applies) return root;
	const dotGit = await realWorkPath(join(root, ".git"), gate);
	if ((await stat(dotGit)).isFile()) {
		const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(dotGit, "utf8"))?.[1];
		if (gitdir !== undefined) await realWorkPath(resolve(root, gitdir), gate);
	}
	return root;
}
