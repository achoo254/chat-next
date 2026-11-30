// How tunelo reaches the work credentials folder and the local clones. They
// may lie in a folder macOS protects (safety/mac-folders.ts) or on a cloud
// drive whose file is not on the disk yet, where one access can wait for
// minutes. So every path is checked against the folders tunelo may enter
// before anything on it is touched, links included; access is asynchronous,
// never on the event loop; and it is waited for a bounded time. A place that
// did not answer is not tried again until its first try ends, so at most one
// try per place hangs.
import { lstat, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, parse, relative, resolve, sep } from "node:path";
import { ConfigStore } from "../../config.ts";
import { MacFolderRefused, MacFolders, hasFullDiskAccess } from "../../safety/mac-folders.ts";

/** The part of MacFolders the work folders need. */
export type FolderGate = Pick<MacFolders, "applies" | "assert">;

const MAX_LINKS = 40;

/** The folders this machine's owner let tunelo into, as its config says (the CLI and tools without the service's MacFolders). */
export function savedFolderGate(configDir: string): FolderGate {
	let saved: Readonly<Record<string, "granted" | "denied">> = {};
	try {
		saved = new ConfigStore(configDir).get().macFolders ?? {};
	} catch {
		// Config that cannot be read grants nothing.
	}
	return new MacFolders({
		platform: process.platform,
		home: homedir(),
		saved: () => saved,
		save: () => undefined,
		forget: () => undefined,
		fullDiskAccess: hasFullDiskAccess,
		// This gate only checks: asking macOS is the owner's action on a device.
		probe: () => Promise.resolve(undefined),
		onChange: () => undefined,
		log: () => undefined,
	});
}

/** tunelo may not enter the folder macOS protects yet; the message tells the owner how to allow it. */
export class WorkFolderRefused extends Error {}

/** Throws WorkFolderRefused unless tunelo may enter `path`; touches nothing in it. */
export function assertWorkFolder(path: string, gate: FolderGate): void {
	try {
		gate.assert(path);
	} catch (err) {
		if (!(err instanceof MacFolderRefused)) throw err;
		throw new WorkFolderRefused(
			err.access === "denied"
				? `macOS refused tunelo access to ${err.folder}: allow tunelo on the Mac in System Settings > Privacy & Security > Files and Folders, then ask for the folder again on this machine's page in Chat`
				: `macOS protects ${err.folder} and tunelo may not enter it yet: on this machine's page in Chat, ask for access to this folder, then allow it on the Mac's screen`,
			{ cause: err },
		);
	}
}

/**
 * The real path of `path`. Where macOS protects folders, each part and each
 * link's target is checked before it is touched, so a link outside every
 * protected folder never leads into one.
 */
export async function realWorkPath(path: string, gate: FolderGate): Promise<string> {
	let target = resolve(path);
	if (!gate.applies) return realpath(target);
	for (let links = 0; links <= MAX_LINKS; links++) {
		const next = await followFirstLink(target, gate);
		if (next === undefined) return realpath(target);
		target = next;
	}
	throw new Error("too many links");
}

/** `target` with its first link replaced by where it points; undefined when it holds none. */
async function followFirstLink(target: string, gate: FolderGate): Promise<string | undefined> {
	const { root } = parse(target);
	const parts = relative(root, target).split(sep).filter((part) => part !== "");
	let current = root;
	for (const [i, part] of parts.entries()) {
		current = join(current, part);
		assertWorkFolder(current, gate);
		if ((await lstat(current)).isSymbolicLink()) return resolve(dirname(current), await readlink(current), ...parts.slice(i + 1));
	}
	return undefined;
}

/** A folder or drive did not answer in time. */
export class WorkFolderTimeout extends Error {
	constructor() {
		super("it did not answer in time: a cloud file may not be on this disk yet, or a prompt or a drive may be waiting");
	}
}

const unanswered = new Set<string>();

/** `access` to `place`, waited for at most `ms`. A place whose last try still hangs fails at once. */
export async function inTime<T>(place: string, ms: number, access: () => Promise<T>): Promise<T> {
	if (unanswered.has(place)) throw new WorkFolderTimeout();
	const running = access();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			unanswered.add(place);
			const answered = () => void unanswered.delete(place);
			running.then(answered, answered);
			reject(new WorkFolderTimeout());
		}, ms);
	});
	try {
		return await Promise.race([running, late]);
	} finally {
		clearTimeout(timer);
	}
}
