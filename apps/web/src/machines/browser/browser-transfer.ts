// What leaves the machine's browser for this device (tunelo 3.97.0+): the
// text selected in a tab, put on this device's clipboard, and the browser's
// downloads, read in pieces over the end-to-end encrypted link and saved
// here. Nothing of either is kept by the page once handed to the device.
import type { MachineLink } from "../link/machine-link.ts";
import { copyText } from "../../messaging/ui/parts.tsx";

/** The most one read asks for (the machine sends no more). */
export const READ_BYTES = 512 * 1024;
/** How long a saved file's object URL lives (the browser has started saving it by then). */
const REVOKE_AFTER_MS = 60_000;

export type CopyOutcome = "copied" | "empty" | "failed";

/** Nothing was selected: the clipboard write is called off. */
class NothingSelected extends Error {}

/**
 * Puts text that arrives later on the clipboard. Called within the click or key press: Safari takes a
 * clipboard write only then, so the write starts at once with the text as a promise
 * (ClipboardItem), and plain writeText is the fallback.
 */
export async function copyArriving(text: Promise<string>): Promise<CopyOutcome> {
	if (typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function") {
		const blob = text.then((t) => {
			if (t === "") throw new NothingSelected();
			return new Blob([t], { type: "text/plain" });
		});
		try {
			await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
			return "copied";
		} catch {
			// The text itself failed (the request's error goes to the caller) or the device refused the
			// promised write: plain text below.
		}
	}
	const t = await text;
	if (t === "") return "empty";
	return (await copyText(t)) ? "copied" : "failed";
}

/** A finished download of the machine's browser, piece by piece; `progress` gets the share read (0 to 1). */
export async function readDownload(link: MachineLink, downloadId: string, progress: (share: number) => void): Promise<Blob> {
	const parts: Uint8Array<ArrayBuffer>[] = [];
	let offset = 0;
	for (;;) {
		const answer = await link.request({ case: "browserDownloadRead", value: { downloadId, offset: BigInt(offset), length: READ_BYTES } });
		if (answer.body.case !== "browserDownloadData") throw new Error("unexpected answer");
		const { data, size } = answer.body.value;
		parts.push(new Uint8Array(data));
		offset += data.byteLength;
		const total = Number(size);
		progress(total === 0 ? 1 : Math.min(offset / total, 1));
		if (offset >= total || data.byteLength === 0) return new Blob(parts);
	}
}

/** Saves the file of the machine a tab shows (tunelo 3.108.0+) to this device; `progress` as readDownload's. */
export async function saveShownFile(link: MachineLink, takeoverId: string, targetId: string, progress: (share: number) => void): Promise<void> {
	const answer = await link.request({ case: "browserFileKeep", value: { takeoverId, targetId } });
	if (answer.body.case !== "browserFileKept") throw new Error("unexpected answer");
	const { downloadId, name } = answer.body.value;
	saveFile(await readDownload(link, downloadId, progress), name);
}

/** Hands a file to the device's own download. */
export function saveFile(blob: Blob, name: string): void {
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = name;
	document.body.append(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
}

