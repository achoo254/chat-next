// A workspace's files changed from here (tunelo 3.109.0+): a text saved, an
// entry made, renamed or moved to the machine's Trash, a file sent up or
// taken down in pieces over the end-to-end encrypted link.
import { ErrorReason, type WsFileWritten } from "@achoo254/chat-proto/remote/remote";
import { sendPieces, newUploadId } from "../attachments.ts";
import { RemoteError } from "../link/machine-link.ts";
import { ask, type WsLink } from "./ws-client.ts";

/** The most the machine takes and sends (remote.proto, WsFileUpload and WsFileDownload). */
export const TRANSFER_MAX_BYTES = 100 * 1024 * 1024;
const PIECE_BYTES = 512 * 1024;
/** The last piece is answered once the machine has put the whole file in place; the trash may take a while too. */
const SLOW_MS = 120_000;

export async function createEntry(link: WsLink, workspaceId: string, path: string, dir: boolean): Promise<void> {
	await ask(link, { case: "wsEntryCreate", value: { workspaceId, path, dir } }, "ack");
}

export async function renameEntry(link: WsLink, workspaceId: string, path: string, name: string): Promise<void> {
	await ask(link, { case: "wsEntryRename", value: { workspaceId, path, name } }, "ack");
}

/** Puts an entry into folder `toDir` ("" is the workspace's own); tunelo 3.110.0+. */
export async function moveEntry(link: WsLink, workspaceId: string, path: string, toDir: string): Promise<void> {
	await ask(link, { case: "wsEntryMove", value: { workspaceId, path, toDir } }, "ack");
}

export async function deleteEntry(link: WsLink, workspaceId: string, path: string): Promise<void> {
	await ask(link, { case: "wsEntryDelete", value: { workspaceId, path } }, "ack", SLOW_MS);
}

export function saveText(link: WsLink, workspaceId: string, file: { path: string; text: string; baseRevision: string; overwrite: boolean }): Promise<WsFileWritten> {
	return ask(link, { case: "wsFileWrite", value: { workspaceId, ...file } }, "wsFileWritten");
}

/** The file on the machine is not the one that was read. */
export function isFileChanged(err: unknown): boolean {
	return err instanceof RemoteError && err.reason === ErrorReason.WORKSPACE_FILE_CHANGED;
}

/** The name is taken on the machine. */
export function isNameTaken(err: unknown): boolean {
	return err instanceof RemoteError && err.reason === ErrorReason.WORKSPACE_FILE_EXISTS;
}

interface Moving {
	readonly signal: AbortSignal;
	/** Bytes that arrived so far. */
	readonly onProgress: (bytes: number) => void;
}

export function uploadToWorkspace(link: WsLink, workspaceId: string, target: { path: string; file: Blob; overwrite: boolean }, moving: Moving): Promise<void> {
	const { path, file, overwrite } = target;
	const uploadId = newUploadId();
	return sendPieces({
		...moving,
		file,
		pieceBytes: PIECE_BYTES,
		send: (offset, data) =>
			ask(link, { case: "wsFileUpload", value: { uploadId, workspaceId, offset: BigInt(offset), data, ...(offset === 0 ? { path, size: BigInt(file.size), overwrite } : {}) } }, "ack", SLOW_MS),
		cancel: () => link.request({ case: "wsFileUploadCancel", value: { uploadId } }),
	});
}

/** The whole file, piece by piece; every piece from the same version of it. */
export async function downloadFromWorkspace(link: WsLink, workspaceId: string, path: string, moving: Moving & { onSize: (bytes: number) => void }): Promise<Blob> {
	const parts: Uint8Array<ArrayBuffer>[] = [];
	let offset = 0;
	let revision = "";
	for (;;) {
		const piece = await ask(link, { case: "wsFileDownload", value: { workspaceId, path, offset: BigInt(offset), length: PIECE_BYTES, revision } }, "wsFileData");
		moving.signal.throwIfAborted();
		const size = Number(piece.size);
		if (offset === 0) moving.onSize(size);
		revision = piece.revision;
		parts.push(new Uint8Array(piece.data));
		offset += piece.data.byteLength;
		moving.onProgress(offset);
		if (offset >= size) return new Blob(parts);
		if (piece.data.byteLength === 0) throw new Error("the file ended early");
	}
}
