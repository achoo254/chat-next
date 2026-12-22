/**
 * Files the tunelo browser downloads, and files of the machine a device saves
 * from the tab showing them, kept for a paired device to save.
 *
 * The browser saves every download into a folder of tunelo's own, named by
 * the browser's id for it (never the user's Downloads, never a name a page
 * chose), and reports its progress. A device sees the list in the browser's
 * state and reads a finished file in pieces over its end-to-end encrypted
 * link. At most the newest DOWNLOAD_KEEP are kept, none for longer than
 * DOWNLOAD_TTL_MS; the folder is emptied when the browser connects again,
 * when its profile is deleted and when tunelo stops. Nothing is logged.
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, open, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";

export const DOWNLOAD_KEEP = 20;
export const DOWNLOAD_TTL_MS = 60 * 60_000;
export const MAX_DOWNLOAD_READ = 512 * 1024;
const MAX_NAME_CHARS = 255;
/** Progress goes to the devices when it moves on by this share of the file, or this often. */
const PROGRESS_STEP = 0.05;
const PROGRESS_MS = 1_000;
const SWEEP_MS = 5 * 60_000;

export type DownloadState = "in-progress" | "done" | "failed";

export interface DownloadInfo {
	id: string;
	name: string;
	totalBytes: number;
	receivedBytes: number;
	state: DownloadState;
	startedAt: number;
}

/** No finished download of that id is kept. */
export class DownloadGone extends Error {}

interface Item extends DownloadInfo {
	announcedBytes: number;
	announcedAt: number;
}

/** The browser's state of a download (Browser.downloadProgress) as kept here. */
function stateOf(state: unknown): DownloadState {
	if (state === "completed") return "done";
	if (state === "canceled") return "failed";
	return "in-progress";
}

export class BrowserDownloads {
	private readonly items = new Map<string, Item>();
	private readonly sweeper: ReturnType<typeof setInterval>;

	constructor(
		readonly dir: string,
		private readonly now: () => number,
		/** The list changed enough for the devices to hear of it. */
		private readonly changed: () => void,
	) {
		this.sweeper = setInterval(() => this.sweep(), SWEEP_MS);
		this.sweeper.unref?.();
	}

	/** An empty folder for the browser to save into (files of an earlier run go). */
	async prepare(): Promise<void> {
		this.items.clear();
		await rm(this.dir, { recursive: true, force: true });
		await mkdir(this.dir, { recursive: true, mode: 0o700 });
	}

	/** Browser.downloadWillBegin. */
	begin(id: string, suggestedName: string): void {
		if (id === "" || this.items.has(id)) return;
		const name = suggestedName.trim().slice(0, MAX_NAME_CHARS) || "download";
		const at = this.now();
		this.items.set(id, { id, name, totalBytes: 0, receivedBytes: 0, state: "in-progress", startedAt: at, announcedBytes: 0, announcedAt: at });
		this.sweep();
		this.changed();
	}

	/** Browser.downloadProgress. */
	progress(id: string, totalBytes: number, receivedBytes: number, rawState: unknown): void {
		const item = this.items.get(id);
		if (!item) return;
		const state = stateOf(rawState);
		item.totalBytes = Math.max(0, totalBytes);
		item.receivedBytes = Math.max(0, receivedBytes);
		const ended = state !== item.state;
		item.state = state;
		if (state === "failed") void rm(join(this.dir, id), { force: true }).catch(() => undefined);
		const now = this.now();
		const step = item.totalBytes > 0 ? (item.receivedBytes - item.announcedBytes) / item.totalBytes : 0;
		if (!ended && step < PROGRESS_STEP && now - item.announcedAt < PROGRESS_MS) return;
		item.announcedBytes = item.receivedBytes;
		item.announcedAt = now;
		this.changed();
	}

	/** Copies a file of the machine among the downloads (no second copy of its bytes where the disk can share them). */
	async keep(path: string): Promise<{ id: string; name: string }> {
		const id = randomUUID();
		const kept = join(this.dir, id);
		await copyFile(path, kept, constants.COPYFILE_FICLONE);
		const { size } = await stat(kept);
		const name = basename(path);
		const at = this.now();
		this.items.set(id, { id, name, totalBytes: size, receivedBytes: size, state: "done", startedAt: at, announcedBytes: size, announcedAt: at });
		this.sweep();
		this.changed();
		return { id, name };
	}

	/** Downloads kept, newest first. */
	list(): DownloadInfo[] {
		return [...this.items.values()].reverse().map(({ id, name, totalBytes, receivedBytes, state, startedAt }) => ({ id, name, totalBytes, receivedBytes, state, startedAt }));
	}

	/** A piece of a finished download, and the file's size. */
	async read(id: string, offset: number, length: number): Promise<{ data: Uint8Array; size: number }> {
		this.sweep();
		const item = this.items.get(id);
		if (item?.state !== "done") throw new DownloadGone("that download is not kept");
		const file = await open(join(this.dir, id), "r").catch(() => {
			throw new DownloadGone("that download is not kept");
		});
		try {
			const { size } = await file.stat();
			const start = Math.min(Math.max(0, offset), size);
			const want = Math.min(Math.max(1, length), MAX_DOWNLOAD_READ, size - start);
			const buffer = Buffer.alloc(want);
			const { bytesRead } = want > 0 ? await file.read(buffer, 0, want, start) : { bytesRead: 0 };
			return { data: new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead), size };
		} finally {
			await file.close();
		}
	}

	/** Every download and its file go (the profile was deleted, tunelo stops). */
	async clear(): Promise<void> {
		const had = this.items.size > 0;
		this.items.clear();
		await rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
		if (had) this.changed();
	}

	close(): void {
		clearInterval(this.sweeper);
	}

	/** Drops downloads past the newest DOWNLOAD_KEEP and finished ones older than DOWNLOAD_TTL_MS, with their files. */
	private sweep(): void {
		const now = this.now();
		const newest = [...this.items.values()].reverse();
		let dropped = false;
		newest.forEach((item, i) => {
			const old = item.state !== "in-progress" && now - item.startedAt > DOWNLOAD_TTL_MS;
			if (i < DOWNLOAD_KEEP && !old) return;
			this.items.delete(item.id);
			dropped = true;
			void rm(join(this.dir, item.id), { force: true }).catch(() => undefined);
		});
		if (dropped) this.changed();
	}
}
