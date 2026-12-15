// Saving a message's file on the device. Photos, and files whose name would
// not tell them apart, are fetched through the media cache and saved under a
// name of their own (a cross-origin link cannot name the download). Anything
// else, and a file too large to hold in memory, opens the short-lived URL: the media host
// sends files with "Content-Disposition: attachment", so the browser
// downloads them without holding the whole file in memory, and plays
// video and audio in a tab.
import type { MediaRef } from "@achoo254/chat-core";
import type { ChatSource } from "../data/source.ts";

/** How long a saved photo's object URL lives (the browser has started the download by then). */
const REVOKE_AFTER_MS = 60_000;

function clickLink(href: string, download: string | null): void {
	const link = document.createElement("a");
	link.href = href;
	if (download !== null) link.download = download;
	else {
		link.target = "_blank";
		link.rel = "noopener noreferrer";
	}
	document.body.append(link);
	link.click();
	link.remove();
}

/** The largest unnamed file fetched whole to be saved under its own name. */
const NAMED_FETCH_MAX = 50 << 20;

/**
 * Names that say nothing about the file, so saving several would pile up as
 * "photo (1).jpg", "photo (2).jpg"... They count as no name. The bridge gives
 * them to a file the other app did not name (server bridge engine fileNameOf:
 * every photo copied from Zalo is "photo.jpg"), and browsers call every
 * picture pasted from the clipboard "image.png".
 */
const PLACEHOLDER_NAME = /^(image|photo|video|voice|audio|document|sticker|gif)\.[a-z0-9]+$/i;

function isUnnamed(fileName: string): boolean {
	return fileName === "" || PLACEHOLDER_NAME.test(fileName);
}

/** The extension of a file without a name of its own: a photo's from its type, anything else's from the placeholder when it has one. */
function extensionOf(media: Pick<MediaRef, "fileName" | "kind" | "mimeType">): string {
	const named = media.kind === "photo" ? -1 : media.fileName.lastIndexOf(".");
	if (named !== -1) return media.fileName.slice(named + 1);
	return media.mimeType.split("/")[1]?.replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "") ?? "";
}

/**
 * A name for a saved file. The sender's own name is kept; a file without one (photos
 * taken in the app or pasted, files copied from another app) is named after its chat and
 * message, so two saved files never share a name.
 */
export function downloadName(media: Pick<MediaRef, "fileName" | "kind" | "mimeType">, chatId: number, seq: number): string {
	if (!isUnnamed(media.fileName)) return media.fileName;
	const ext = extensionOf(media);
	const base = media.kind === "photo" ? "anh" : media.kind === "video" ? "video" : "file";
	const name = `${base}-${chatId}-${seq}`;
	return ext === "" ? name : `${name}.${ext}`;
}

/**
 * Downloads the file of message (chatId, seq). Resolves false when the
 * message is gone (deleted for everyone, no longer visible).
 *
 * `several`: one of many saved in a row (the selection bar). Only the first
 * new tab of a click survives the popup blocker, so every file that fits in
 * memory is then fetched and saved in place under its name instead.
 */
export async function downloadMedia(
	source: ChatSource,
	chatId: number,
	seq: number,
	media: MediaRef,
	several = false,
): Promise<boolean> {
	const request = { chatId, seq, fileId: media.fileId, kind: media.kind };
	const fits = media.size <= NAMED_FETCH_MAX;
	if (media.kind === "photo" || (fits && (several || isUnnamed(media.fileName)))) {
		const file = await source.mediaFile(request);
		if (file.status === "unavailable") return false;
		const url = URL.createObjectURL(file.blob);
		clickLink(url, downloadName(media, chatId, seq));
		setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
		return true;
	}
	const signed = await source.mediaUrl(request);
	if (signed === null) return false;
	clickLink(signed.url, null);
	return true;
}
