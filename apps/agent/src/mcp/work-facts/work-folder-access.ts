// How tunelo reaches the work credentials folder and the local clones. They
// may lie in a folder macOS protects (safety/mac-folders.ts) or on a cloud
// drive whose file is not on the disk yet, where one access can wait for
// minutes. So every path is checked against the folders tunelo may enter
// before anything on it is touched, links included; access is asynchronous,
// never on the event loop; and it is waited for a bounded time. A place that
// did not answer is not tried again until its first try ends, and only a few
// accesses run at once. One that hangs keeps its slot until it really ends:
// together they never take every thread the service reads files with.
import { lstat, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, parse, relative, resolve, sep } from "node:path";
import { ConfigStore } from "../../config.ts";
import { MacFolderRefused, MacFolders, fixedFolders, hasFullDiskAccess } from "../../safety/mac-folders.ts";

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

/** macOS's own path of the startup disk's data: the same files as "/". */
const DATA_VOLUME = "/System/Volumes/Data";

/** A name as macOS's disks compare it: neither its case nor how its accents are composed counts. */
function diskName(path: string): string {
	return path.normalize("NFC").toLowerCase();
}

/**
 * `path` with the folders macOS protects (and what holds them) spelled as
 * MacFolders knows them, as `~/documents` is ~/Documents on disk. Below
 * CloudStorage and /Volumes any other spelling of a name is a folder nobody
 * granted, so it is refused. Reads nothing.
 */
export function spelledAsProtected(path: string, home = homedir()): string {
	const direct = diskName(path).startsWith(`${diskName(DATA_VOLUME)}/`) ? path.slice(DATA_VOLUME.length) : path;
	const known = [...fixedFolders(home), join(home, "Library", "CloudStorage"), "/Volumes"];
	const composed = direct.normalize("NFC");
	const folder = known.find((f) => diskName(direct) === diskName(f) || diskName(direct).startsWith(`${diskName(f)}/`));
	return folder === undefined ? direct : folder + composed.slice(folder.normalize("NFC").length);
}

/** Throws WorkFolderRefused unless tunelo may enter `path`; touches nothing in it. */
export function assertWorkFolder(path: string, gate: FolderGate): void {
	try {
		gate.assert(path);
		if (gate.applies) gate.assert(spelledAsProtected(path));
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

/** Accesses running at once, those that hang included (Node reads files with four threads). */
export const MAX_ACCESSES = 3;

const unanswered = new Set<string>();
let running = 0;
const queue: (() => void)[] = [];

/** Starts `access` in the slot it was given, and hands the slot on once it really ends. */
function inSlot<T>(access: () => Promise<T>): Promise<T> {
	running++;
	// An access that throws at once still gives its slot back.
	const work = Promise.resolve().then(access);
	const ended = () => {
		running--;
		queue.shift()?.();
	};
	work.then(ended, ended);
	return work;
}

/**
 * `access` to `place`, waited for at most `ms`, the wait for a slot included.
 * A place whose last try still hangs fails at once.
 */
export function inTime<T>(place: string, ms: number, access: () => Promise<T>): Promise<T> {
	if (unanswered.has(place)) return Promise.reject(new WorkFolderTimeout());
	return new Promise<T>((resolve, reject) => {
		let work: Promise<T> | undefined;
		const start = () => {
			work = inSlot(access);
			work.then(resolve, reject).finally(() => clearTimeout(timer));
		};
		const timer = setTimeout(() => {
			reject(new WorkFolderTimeout());
			if (!work) return void queue.splice(queue.indexOf(start), 1);
			unanswered.add(place);
			const answered = () => void unanswered.delete(place);
			work.then(answered, answered);
		}, ms);
		if (running < MAX_ACCESSES) start();
		else queue.push(start);
	});
}
