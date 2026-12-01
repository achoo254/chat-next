// The reader's own settings, kept in this browser: the text size, and the
// passage each document was last read at (per account, so a shared browser
// never shows one account where another stopped). Only the passage's anchor
// is kept, never any text of the document.
import { useSyncExternalStore } from "react";

export type TextSize = "small" | "medium" | "large";
export const TEXT_SIZES: readonly TextSize[] = ["small", "medium", "large"];

const SIZE_KEY = "kb:text-size";
const PLACE_PREFIX = "kb:read:";
/** Places kept per account; the oldest go first. */
const MAX_PLACES = 200;

function read(key: string): string | null {
	try {
		return window.localStorage.getItem(key);
	} catch {
		return null;
	}
}

function write(key: string, value: string | null): void {
	try {
		if (value === null) window.localStorage.removeItem(key);
		else window.localStorage.setItem(key, value);
	} catch {
		// Private mode or a full storage: the setting lasts this visit only.
	}
}

const sizeListeners = new Set<() => void>();
let sizeNow: TextSize | null = null;

export function textSize(): TextSize {
	if (sizeNow === null) {
		const stored = read(SIZE_KEY);
		sizeNow = TEXT_SIZES.find((size) => size === stored) ?? "medium";
	}
	return sizeNow;
}

export function setTextSize(size: TextSize): void {
	sizeNow = size;
	write(SIZE_KEY, size);
	for (const listener of sizeListeners) listener();
}

export function useTextSize(): TextSize {
	return useSyncExternalStore(
		(listener) => {
			sizeListeners.add(listener);
			return () => sizeListeners.delete(listener);
		},
		textSize,
	);
}

/** Document id → anchor, the most recently read last. */
function places(userId: number): Map<string, string> {
	const out = new Map<string, string>();
	const raw = read(PLACE_PREFIX + String(userId));
	if (raw === null) return out;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return out;
		for (const [id, anchor] of Object.entries(parsed)) if (typeof anchor === "string") out.set(id, anchor);
	} catch {
		// A damaged entry: start again.
	}
	return out;
}

/** The passage the user last read the document at, or null. */
export function readingPlace(userId: number, documentId: string): string | null {
	return places(userId).get(documentId) ?? null;
}

/** Keeps the passage being read; the most recent last, so the oldest are dropped first. */
export function saveReadingPlace(userId: number, documentId: string, anchor: string): void {
	const all = places(userId);
	if (all.get(documentId) === anchor) return;
	all.delete(documentId);
	all.set(documentId, anchor);
	const kept = [...all].slice(-MAX_PLACES);
	write(PLACE_PREFIX + String(userId), JSON.stringify(Object.fromEntries(kept)));
}
