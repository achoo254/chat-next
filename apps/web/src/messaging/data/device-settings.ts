// Options kept on this device only (settings.html#notifications, the info
// column of a Telegram chat): they need no server. Read with
// useSyncExternalStore through the use… hooks.
import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

function readFlag(key: string): boolean {
	try {
		return window.localStorage.getItem(key) === "1";
	} catch {
		return false;
	}
}

function writeFlag(key: string, on: boolean): void {
	try {
		if (on) window.localStorage.setItem(key, "1");
		else window.localStorage.removeItem(key);
	} catch {
		// Storage off (privacy mode): the choice is not kept.
	}
	for (const listener of [...listeners]) listener();
}

const soundKey = (selfId: number): string => `chat:sound-in-chat:${selfId}`;
const hideGifsKey = (selfId: number): string => `chat:hide-telegram-gifs:${selfId}`;

/** "Phát âm thanh khi đang mở chat": off unless the user turned it on. */
export function soundInChat(selfId: number): boolean {
	return readFlag(soundKey(selfId));
}

export function setSoundInChat(selfId: number, on: boolean): void {
	writeFlag(soundKey(selfId), on);
}

export function useSoundInChat(selfId: number): boolean {
	return useSyncExternalStore(subscribe, () => soundInChat(selfId));
}

/** "Hiện ảnh GIF" of Telegram chats, for all of them at once: on unless the user turned it off. */
export function setTelegramGifsShown(selfId: number, shown: boolean): void {
	writeFlag(hideGifsKey(selfId), !shown);
}

export function useTelegramGifsShown(selfId: number): boolean {
	return !useSyncExternalStore(subscribe, () => readFlag(hideGifsKey(selfId)));
}
