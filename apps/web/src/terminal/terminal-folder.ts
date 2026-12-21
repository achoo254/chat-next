// A folder dragged from this computer's file manager onto a session's
// terminal (tunelo 3.105.0+). The browser tells the page the folder's name and
// what it holds, never where it is, so the machine looks for a folder of that
// name holding those entries (FolderLocate) and the dock types the path it
// answers, as a terminal does for a folder dropped onto it. Right only when
// the folder is on the session's machine.
import { ErrorReason } from "@achoo254/chat-proto/remote/remote";
import type { MachineLink } from "../machines/link/machine-link.ts";
import { unsupportedByMachine } from "../machines/machine-errors.ts";

/** Entries sent at most: enough for the machine to tell folders of the same name apart. */
export const MAX_FOLDER_ENTRIES = 32;

/** The machine's tunelo is too old to look for a dropped folder. */
export class FolderUnsupported extends Error {}

/** Names of the folder's first entries (one read of the browser's reader); [] when it cannot be read. */
export function folderEntryNames(folder: Pick<FileSystemDirectoryEntry, "createReader">, max = MAX_FOLDER_ENTRIES): Promise<string[]> {
	return new Promise((done) => {
		folder.createReader().readEntries(
			(entries) => done(entries.slice(0, max).map((e) => e.name)),
			() => done([]),
		);
	});
}

/** The folder's path on the machine; "" when the machine found none. */
export async function locateOnMachine(link: Pick<MachineLink, "request">, name: string, entries: readonly string[]): Promise<string> {
	try {
		const frame = await link.request({ case: "folderLocate", value: { name, entries: [...entries] } });
		if (frame.body.case === "folderLocated") return frame.body.value.path;
		if (frame.body.case === "error" && frame.body.value.reason === ErrorReason.UNSUPPORTED_REQUEST) throw new FolderUnsupported(name);
		throw new Error("the machine did not answer the folder");
	} catch (err) {
		if (unsupportedByMachine(err)) throw new FolderUnsupported(name);
		throw err;
	}
}
