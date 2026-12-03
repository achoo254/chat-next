// A media file of the machine that a device opens in the tunelo browser by its path
// (file:///…/shot.jpg). Only devices may, and only a picture, a video, a sound or a PDF that is a
// regular file: a folder would list the disk, and other files are not shown. A PDF opens in
// tunelo's own viewer (pdf-viewer.ts). Claude's own tools still open http and https pages only.
import { stat } from "node:fs/promises";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

const MEDIA = new Set([
	// pictures
	".jpg", ".jpeg", ".png", ".gif", ".webp", ".avif", ".bmp", ".svg", ".ico",
	// videos
	".mp4", ".webm", ".mov", ".m4v", ".ogv",
	// sounds
	".mp3", ".wav", ".ogg", ".oga", ".m4a", ".aac", ".flac", ".opus",
	// documents
	".pdf",
]);

export class LocalMediaError extends Error {}

/** Whether a file: address names a kind of media the browser shows. */
export function isMediaPath(path: string): boolean {
	return MEDIA.has(extname(path).toLowerCase());
}

export function isPdfPath(path: string): boolean {
	return extname(path).toLowerCase() === ".pdf";
}

/** The file named by a file: address when it is a media file that exists; throws otherwise. */
export async function checkLocalMedia(url: URL): Promise<{ href: string; path: string; size: number }> {
	if (url.host !== "" && url.host !== "localhost") throw new LocalMediaError("only files of this machine open");
	let path: string;
	try {
		path = fileURLToPath(url);
	} catch {
		throw new LocalMediaError("that is not a file path");
	}
	if (!isMediaPath(path)) throw new LocalMediaError("only pictures, videos, sounds and PDFs open from a path");
	const info = await stat(path).catch(() => undefined);
	if (!info) throw new LocalMediaError(`${path} does not exist`);
	if (!info.isFile()) throw new LocalMediaError(`${path} is not a file`);
	return { href: url.href, path, size: info.size };
}
