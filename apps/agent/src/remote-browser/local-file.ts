// A file or folder of the machine that a device opens in the tunelo browser by its path
// (file:///…/notes.txt). Only devices may: Claude's own tools still open http and https pages only.
// Chrome shows what it can (pages, text, pictures, videos, sounds, folders); a PDF opens in tunelo's
// own viewer (pdf-viewer.ts), as Chrome without a window shows none.
import { stat } from "node:fs/promises";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

/** Why a typed path does not open: it names nothing, or a file of another machine (subject: the path, or that machine). */
export class LocalFileError extends Error {
	constructor(
		readonly kind: "not-found" | "not-local",
		readonly subject: string,
		message: string,
	) {
		super(message);
	}
}

export function isPdfPath(path: string): boolean {
	return extname(path).toLowerCase() === ".pdf";
}

/** The file or folder named by a file: address when it exists on this machine; throws otherwise. */
export async function checkLocalFile(url: URL): Promise<{ href: string; path: string; size: number; folder: boolean }> {
	if (url.host !== "" && url.host !== "localhost") throw new LocalFileError("not-local", url.host, "only files of this machine open");
	let path: string;
	try {
		path = fileURLToPath(url);
	} catch {
		throw new LocalFileError("not-found", url.href, "that is not a file path");
	}
	const info = await stat(path).catch(() => undefined);
	if (!info) throw new LocalFileError("not-found", path, `${path} does not exist`);
	return { href: url.href, path, size: info.size, folder: info.isDirectory() };
}
