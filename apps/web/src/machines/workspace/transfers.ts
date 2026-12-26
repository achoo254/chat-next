// Files on their way between this device and a workspace: uploads one after
// another, downloads as asked. A transfer goes on when the panel closes. An
// upload whose name is taken waits for the user: replace it, or not.
import { saveFile } from "../browser/browser-transfer.ts";
import { baseName, childPath } from "./explorer/tree-model.ts";
import { downloadFromWorkspace, isNameTaken, TRANSFER_MAX_BYTES, uploadToWorkspace } from "./file-ops.ts";
import { Held, perWorkspace } from "./per-workspace.ts";
import type { WsLink } from "./ws-client.ts";

export type TransferState =
	| { readonly kind: "waiting" }
	| { readonly kind: "moving"; readonly bytes: number }
	/** An upload onto a name that is taken. */
	| { readonly kind: "taken" }
	| { readonly kind: "done" }
	/** Larger than the machine takes. */
	| { readonly kind: "too-large" }
	| { readonly kind: "failed"; readonly error: unknown };

export interface Transfer {
	readonly id: number;
	readonly direction: "up" | "down";
	readonly path: string;
	readonly size: number;
	readonly state: TransferState;
}

/** How long a finished transfer still shows. */
const DONE_SHOWN_MS = 4000;

const ended = (t: Transfer) => t.state.kind !== "waiting" && t.state.kind !== "moving";

export class Transfers {
	readonly list = new Held<readonly Transfer[]>([]);
	private readonly files = new Map<number, File>();
	private readonly stops = new Map<number, AbortController>();
	private readonly placed = new Set<(dir: string) => void>();
	private nextId = 1;
	private uploading = false;

	constructor(
		private readonly link: WsLink,
		private readonly workspaceId: string,
	) {}

	/** Calls `listener` with the path of every file that arrived in the workspace. */
	onPlaced(listener: (path: string) => void): () => void {
		this.placed.add(listener);
		return () => void this.placed.delete(listener);
	}

	upload(dir: string, files: readonly File[]): void {
		for (const file of files) {
			const id = this.add("up", childPath(dir, file.name), file.size, file.size > TRANSFER_MAX_BYTES ? { kind: "too-large" } : { kind: "waiting" });
			if (file.size <= TRANSFER_MAX_BYTES) this.files.set(id, file);
		}
		void this.next();
	}

	download(path: string): void {
		if (this.list.get().some((t) => t.direction === "down" && t.path === path && !ended(t))) return;
		for (const old of this.list.get()) if (old.direction === "down" && old.path === path) this.dismiss(old.id);
		const id = this.add("down", path, 0, { kind: "moving", bytes: 0 });
		void this.run(id, async (moving) => {
			const blob = await downloadFromWorkspace(this.link, this.workspaceId, path, { ...moving, onSize: (size) => this.change(id, { size }) });
			saveFile(blob, baseName(path));
		});
	}

	/** Sends an upload whose name was taken again, onto the file that has it. */
	replace(id: number): void {
		const at = this.list.get().find((t) => t.id === id);
		if (at?.state.kind !== "taken") return;
		this.change(id, { state: { kind: "waiting" } });
		this.overwrite.add(id);
		void this.next();
	}

	private readonly overwrite = new Set<number>();

	/** Stops a transfer that goes on and takes it off the list. */
	dismiss(id: number): void {
		this.stops.get(id)?.abort();
		this.files.delete(id);
		this.overwrite.delete(id);
		this.list.set(this.list.get().filter((t) => t.id !== id));
	}

	private add(direction: Transfer["direction"], path: string, size: number, state: TransferState): number {
		const id = this.nextId++;
		this.list.set([...this.list.get(), { id, direction, path, size, state }]);
		return id;
	}

	private change(id: number, change: Partial<Transfer>): void {
		this.list.set(this.list.get().map((t) => (t.id === id ? { ...t, ...change } : t)));
	}

	/** Uploads what waits, one file at a time. */
	private async next(): Promise<void> {
		if (this.uploading) return;
		this.uploading = true;
		try {
			for (;;) {
				const up = this.list.get().find((t) => t.direction === "up" && t.state.kind === "waiting");
				const file = up === undefined ? undefined : this.files.get(up.id);
				if (up === undefined || file === undefined) return;
				await this.run(up.id, (moving) => uploadToWorkspace(this.link, this.workspaceId, { path: up.path, file, overwrite: this.overwrite.has(up.id) }, moving));
			}
		} finally {
			this.uploading = false;
		}
	}

	private async run(id: number, move: (moving: { signal: AbortSignal; onProgress: (bytes: number) => void }) => Promise<void>): Promise<void> {
		const stop = new AbortController();
		this.stops.set(id, stop);
		this.change(id, { state: { kind: "moving", bytes: 0 } });
		try {
			await move({ signal: stop.signal, onProgress: (bytes) => this.change(id, { state: { kind: "moving", bytes } }) });
			if (stop.signal.aborted) return;
			this.change(id, { state: { kind: "done" } });
			this.files.delete(id);
			setTimeout(() => this.dismiss(id), DONE_SHOWN_MS);
			const done = this.list.get().find((t) => t.id === id);
			if (done?.direction === "up") for (const listener of [...this.placed]) listener(done.path);
		} catch (error) {
			// Dismissed meanwhile: it is off the list already.
			this.change(id, { state: isNameTaken(error) ? { kind: "taken" } : { kind: "failed", error } });
		} finally {
			this.stops.delete(id);
		}
	}
}

export const transfersOf = perWorkspace((link, workspaceId) => new Transfers(link, workspaceId));
