// Copying a message's picture to the clipboard, to paste it in another app.
// Browsers take only PNG there, so any other format is redrawn as PNG first
// (a moving GIF gives its first frame).
import type { MediaRef } from "@achoo254/chat-core";
import type { ChatSource } from "../data/source.ts";

const PNG = "image/png";

/** Pictures sent as a file that browsers can draw. */
const DRAWABLE = /^image\/(?:png|jpeg|webp|gif|avif|bmp)$/i;

/** The largest picture sent as a file that is fetched whole to be copied. */
const COPY_MAX = 50 << 20;

/** A picture, in a browser that can put one on the clipboard. */
export function canCopyImage(media: Pick<MediaRef, "kind" | "mimeType" | "size">): boolean {
	if (typeof ClipboardItem === "undefined" || typeof navigator.clipboard?.write !== "function") return false;
	return media.kind === "photo" || (media.kind === "document" && DRAWABLE.test(media.mimeType) && media.size <= COPY_MAX);
}

async function toPng(blob: Blob): Promise<Blob> {
	if (blob.type === PNG) return blob;
	const bitmap = await createImageBitmap(blob);
	try {
		const canvas = document.createElement("canvas");
		canvas.width = bitmap.width;
		canvas.height = bitmap.height;
		const context = canvas.getContext("2d");
		if (context === null) throw new Error("no 2d canvas");
		context.drawImage(bitmap, 0, 0);
		return await new Promise<Blob>((resolve, reject) => {
			canvas.toBlob((png) => (png === null ? reject(new Error("picture not encoded")) : resolve(png)), PNG);
		});
	} finally {
		bitmap.close();
	}
}

/**
 * Copies the picture of message (chatId, seq); "gone" when the message is no
 * longer there. Call it straight from the click: Safari only allows a
 * clipboard write started there, so the write starts at once with a promise
 * of the picture instead of waiting for the download.
 */
export async function copyImage(source: ChatSource, chatId: number, seq: number, media: MediaRef): Promise<"copied" | "gone" | "failed"> {
	let gone = false;
	const png = source.mediaFile({ chatId, seq, fileId: media.fileId, kind: media.kind }).then((file) => {
		if (file.status === "unavailable") {
			gone = true;
			throw new Error("media unavailable");
		}
		return toPng(file.blob);
	});
	// The browser may refuse the write without ever reading the promise.
	png.catch(() => undefined);
	try {
		await navigator.clipboard.write([new ClipboardItem({ [PNG]: png })]);
		return "copied";
	} catch {
		return gone ? "gone" : "failed";
	}
}
