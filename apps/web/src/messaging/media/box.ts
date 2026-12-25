// Fixed boxes of photos and videos (mockups/media.html#message-media): a
// message carries the size of its file, so the box has the right shape
// before anything is downloaded and nothing moves when the image lands.
// Part of the first chunk (the bubble reserves the box while the media
// module loads), so it stays tiny.
import type { MediaRef } from "@achoo254/chat-core";

/** Widest photo or video in a bubble (mock .media-w). */
export const MEDIA_MAX_W = 300;
export const MEDIA_MAX_H = 360;
const MIN_W = 120;
const MIN_H = 90;

export interface Box {
	readonly width: number;
	readonly height: number;
}

/** The box of a picture of width × height; 4:3 at full width when its size is unknown. */
export function mediaBox(width: number, height: number, maxWidth = MEDIA_MAX_W, maxHeight = MEDIA_MAX_H): Box {
	if (!(width > 0) || !(height > 0)) return { width: maxWidth, height: Math.round((maxWidth * 3) / 4) };
	const scale = Math.min(maxWidth / width, maxHeight / height);
	return {
		width: Math.min(maxWidth, Math.max(MIN_W, Math.round(width * scale))),
		height: Math.min(maxHeight, Math.max(MIN_H, Math.round(height * scale))),
	};
}

/** Rough width of one caption character at the message font (15px). */
const CAPTION_CHAR_PX = 7;
/** The caption's side margins inside a media bubble (2 × --space-2). */
const CAPTION_PAD_PX = 16;

/**
 * The box of a picture with a caption. A narrow picture (a phone screenshot)
 * sets the bubble's width, so a long caption would wrap into a thin column;
 * as Telegram does, the box widens towards the caption's longest line, up to
 * the widest picture, and keeps its height. The picture is then drawn whole
 * in the middle of the box over a blurred copy of itself (media.css .wide).
 */
export function captionedBox(box: Box, caption: string, maxWidth = MEDIA_MAX_W): Box {
	const longest = caption.split("\n").reduce((most, line) => Math.max(most, line.trim().length), 0);
	if (longest === 0) return box;
	const wanted = longest * CAPTION_CHAR_PX + CAPTION_PAD_PX;
	return { width: Math.max(box.width, Math.min(maxWidth, wanted)), height: box.height };
}

/** Photos and videos show as a picture; every other kind as a card. */
export function isVisual(media: Pick<MediaRef, "kind">): boolean {
	return media.kind === "photo" || media.kind === "video";
}

/**
 * A sticker the bridge copied from another app: Chat Bridge stores it as
 * sticker.webp or sticker.png (still), sticker.webm (video) or sticker.tgs
 * (animated). It is drawn bare, without a bubble, as Telegram does.
 */
export function isSticker(media: Pick<MediaRef, "kind" | "mimeType" | "fileName">): boolean {
	const name = media.fileName.toLowerCase();
	if (!name.startsWith("sticker.")) return false;
	switch (media.kind) {
		case "photo":
			return media.mimeType === "image/webp" || media.mimeType === "image/png";
		case "video":
			return media.mimeType === "video/webm";
		case "document":
			return name.endsWith(".tgs");
		default:
			return false;
	}
}

/** A GIF the bridge copied from Telegram: a silent MP4 stored as gif.mp4 that loops in place. */
export function isGif(media: Pick<MediaRef, "kind" | "mimeType" | "fileName">): boolean {
	return media.kind === "video" && media.mimeType === "video/mp4" && media.fileName.toLowerCase() === "gif.mp4";
}

/** A GIF the bridge copied as an image (gif.gif, gif.webp): only the original moves, its renditions are still. */
export function isGifImage(media: Pick<MediaRef, "kind" | "fileName">): boolean {
	return media.kind === "photo" && /^gif\.(gif|webp)$/i.test(media.fileName);
}

/** A GIF or a sticker: drawn bare when alone, and hidden for the people the user chose (data/device-settings.ts). */
export function isGifOrSticker(media: Pick<MediaRef, "kind" | "mimeType" | "fileName">): boolean {
	return isSticker(media) || isGif(media) || isGifImage(media);
}

/**
 * Inline style of a picture box: a fixed width that shrinks with the
 * bubble on narrow screens, the height following the aspect ratio.
 */
export function boxStyle(box: Box): { width: string; aspectRatio: string } {
	return { width: `${box.width}px`, aspectRatio: `${box.width} / ${box.height}` };
}

/** Rows × columns of an album grid (media.css .album.nN): squares, a wide first cell for three. */
export function albumBox(count: number): Box {
	const width = MEDIA_MAX_W;
	if (count <= 2) return { width, height: width / 2 };
	if (count <= 4) return { width, height: width };
	return { width, height: Math.ceil(count / 3) * (width / 3) };
}
