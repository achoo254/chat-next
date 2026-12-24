/**
 * A plugin folder on this machine for the AI kit's session tools (ADR 0050):
 * kb_kit_propose reads a folder (`dir`) instead of the AI copying every file
 * into the call, and kb_kit_get writes a version into a new folder instead of
 * answering with every file. Which folders a session may name is decided by
 * folderRefusal; the reading refuses links, special files, env files, too many
 * files and a total too large for one MCP call.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isInside } from "../accounts/paths.ts";
import { canonicalPath, SECRET_VOLUMES } from "../safety/sensitive-paths.ts";
import { type KitFile, pathParts, writeFiles } from "./kit-client.ts";

/** The server takes at most 300 files a plugin. */
export const MAX_DIR_FILES = 300;
/**
 * An MCP call is at most 1 MiB; the files' encoded content may take this
 * much of it, leaving the rest for the JSON around them and the other fields.
 */
export const MAX_DIR_ENCODED_BYTES = 900 * 1024;

/** Names never sent: a repository's own data and build or cache leftovers. */
const SKIPPED_NAMES = new Set([".git", "__pycache__", ".DS_Store", "node_modules"]);
const skipped = (name: string): boolean => SKIPPED_NAMES.has(name) || name.endsWith(".pyc");
/** `.env`, `.env.local`, `.env.production`…: a file of secrets, never part of a plugin. */
const isEnvFile = (name: string): boolean => /^\.env(\.|$)/i.test(name);

/** A folder a session named that cannot be used; its message says why, for the AI to tell the user. */
export class KitDirRefused extends Error {}

/** A plugin file as kb_kit_propose takes it. */
export interface WireFile {
	path: string;
	content: string;
	encoding: "utf8" | "base64";
	executable: boolean;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** The bytes as text when they are valid UTF-8 without NUL; undefined for any other bytes. */
function asText(bytes: Buffer): string | undefined {
	if (bytes.includes(0)) return undefined;
	try {
		return utf8.decode(bytes);
	} catch {
		return undefined;
	}
}

/** The size a file takes in the call once encoded: its UTF-8 bytes, or base64's 4 for each 3. */
const encodedSize = (file: WireFile): number => Buffer.byteLength(file.path, "utf8") + Buffer.byteLength(file.content, file.encoding === "base64" ? "ascii" : "utf8");

/**
 * Every file of the plugin folder `dir` as kb_kit_propose takes them, paths
 * with `/`, in a stable order. Throws KitDirRefused, nothing read past the
 * first problem, on a link, a special file, an env file, a path a plugin
 * cannot hold, more than MAX_DIR_FILES files or more than
 * MAX_DIR_ENCODED_BYTES once encoded.
 */
export function readPluginDir(dir: string): WireFile[] {
	const root = lstatSync(dir, { throwIfNoEntry: false });
	if (!root) throw new KitDirRefused(`the folder ${dir} does not exist`);
	if (root.isSymbolicLink()) throw new KitDirRefused(`${dir} is a link: name the folder it points to`);
	if (!root.isDirectory()) throw new KitDirRefused(`${dir} is not a folder`);
	const manifest = lstatSync(join(dir, ".claude-plugin", "plugin.json"), { throwIfNoEntry: false });
	if (!manifest?.isFile()) throw new KitDirRefused(`${dir} holds no .claude-plugin/plugin.json: name the plugin's own folder`);

	const files: WireFile[] = [];
	let total = 0;
	const walk = (rel: string[]): void => {
		const names = readdirSync(join(dir, ...rel)).sort();
		for (const name of names) {
			if (skipped(name)) continue;
			const parts = [...rel, name];
			const path = parts.join("/");
			if (isEnvFile(name)) throw new KitDirRefused(`${path} looks like an env file: plugins read secrets at run time, never hold them; move it out of the folder`);
			if (name.includes("\\") || pathParts(path) === undefined) throw new KitDirRefused(`${path}: a plugin's paths cannot hold \\ or ..`);
			const full = join(dir, ...parts);
			const stat = lstatSync(full);
			if (stat.isSymbolicLink()) throw new KitDirRefused(`${path} is a link: a plugin holds its own files only`);
			if (stat.isDirectory()) {
				walk(parts);
				continue;
			}
			if (!stat.isFile()) throw new KitDirRefused(`${path} is not a regular file`);
			if (files.length >= MAX_DIR_FILES) throw new KitDirRefused(`the folder holds more than ${MAX_DIR_FILES} files`);
			// A file already larger than the whole budget is refused before it is read.
			if (stat.size > MAX_DIR_ENCODED_BYTES) throw new KitDirRefused(tooLarge());
			const bytes = readFileSync(full);
			const text = asText(bytes);
			const file: WireFile = {
				path,
				content: text ?? bytes.toString("base64"),
				encoding: text === undefined ? "base64" : "utf8",
				executable: (stat.mode & 0o100) !== 0,
			};
			total += encodedSize(file);
			if (total > MAX_DIR_ENCODED_BYTES) throw new KitDirRefused(tooLarge());
			files.push(file);
		}
	};
	walk([]);
	return files;
}

const tooLarge = (): string => `the folder's files take more than ${MAX_DIR_ENCODED_BYTES / 1024} KiB once encoded, too large for one call`;

/**
 * Writes `files` into `dir`, a folder that must not exist yet or be empty
 * (made when missing), scripts executable; the paths written. Throws
 * KitDirRefused when the folder is in use; a path leaving it throws as
 * writeFiles does.
 */
export function writePluginDir(dir: string, files: readonly KitFile[]): string[] {
	checkFreshDir(dir);
	writeFiles(dir, files);
	return files.map((f) => f.path);
}

/** Throws KitDirRefused unless `dir` is missing or an empty folder (not a link). */
export function checkFreshDir(dir: string): void {
	const stat = lstatSync(dir, { throwIfNoEntry: false });
	if (!stat) return;
	if (stat.isSymbolicLink() || !stat.isDirectory()) throw new KitDirRefused(`${dir} exists and is not a folder`);
	if (readdirSync(dir).length > 0) throw new KitDirRefused(`${dir} is not empty: name a new or empty folder`);
}

/** Where a session may name a plugin folder. */
export interface KitDirRoots {
	/** The user's home folder. */
	home: string;
	/** tunelo's config folder; its `data/ai-kit` folder is allowed. */
	configDir: string;
	/** The session's working folder, if any. */
	sessionDir?: string | undefined;
	/** The machine's trusted and pinned folders. */
	machineDirs: readonly string[];
	/** Paths a session may never reach (tunelo's own folders, the user's secrets). */
	isSensitive: (path: string) => boolean;
}

/**
 * Why a session may not name `dir`; undefined when it may. Allowed: inside
 * the session's working folder or one of the machine's trusted or pinned
 * folders (not a sensitive path), or inside ~/.claude/skills or tunelo's
 * `data/ai-kit` (both inside sensitive folders, named on purpose). Never
 * inside iCloud's «ENV production» or the encrypted env volumes. Links are resolved before comparing.
 */
export function folderRefusal(dir: string, roots: KitDirRoots): string | undefined {
	if (!isAbsolute(dir)) return "dir must be an absolute path";
	const real = canonicalPath(dir);
	const within = (root: string): boolean => isInside(real, canonicalPath(root));
	const envProduction = [join(roots.home, "Library", "Mobile Documents", "com~apple~CloudDocs", "ENV production"), join(roots.home, "iCloudDrive", "ENV production"), ...SECRET_VOLUMES];
	if (envProduction.some(within)) return `${dir} is inside «ENV production» or an encrypted env volume, which holds secrets: never a plugin`;
	const kitDirs = [join(roots.home, ".claude", "skills"), join(roots.configDir, "data", "ai-kit")];
	if (kitDirs.some(within)) return undefined;
	const userDirs = [...(roots.sessionDir ? [roots.sessionDir] : []), ...roots.machineDirs];
	if (!userDirs.some(within)) {
		return `${dir} is outside this session's working folder, the machine's trusted or pinned folders, ~/.claude/skills and tunelo's ai-kit folder: copy the plugin into one of them first`;
	}
	if (roots.isSensitive(dir)) return `${dir} is a sensitive folder (secrets or tunelo's own files): a session never reads or writes a plugin there`;
	return undefined;
}

/** The JSON Schema of a kb_kit_* tool as a session sees it: `dir` added to kit_propose (files then optional) and kit_get. */
export function withDirArgument(tool: "kit_propose" | "kit_get", schema: Record<string, unknown>): Record<string, unknown> {
	const properties = typeof schema.properties === "object" && schema.properties !== null ? (schema.properties as Record<string, unknown>) : {};
	const required = Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : [];
	const dir =
		tool === "kit_propose"
			? "Absolute path of the plugin's folder on this machine (the one holding .claude-plugin/plugin.json): tunelo reads every file itself. Prefer it to files; send one of the two."
			: "Absolute path of a new or empty folder on this machine: tunelo writes the version's files there and answers with their paths instead of their content.";
	return {
		...schema,
		properties: { ...properties, dir: { type: "string", description: dir } },
		required: tool === "kit_propose" ? required.filter((r) => r !== "files") : required,
	};
}

/** The line added to those tools' descriptions. */
export const DIR_HINT = " Prefer dir (a folder on this machine, inside the session's working folder, a trusted or pinned folder, ~/.claude/skills or tunelo's ai-kit folder): tunelo reads or writes the files itself.";
