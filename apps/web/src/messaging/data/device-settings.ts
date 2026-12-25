// Options kept on this device only (settings.html#notifications, whose GIFs
// are hidden in Telegram chats): they need no server. Read with
// useSyncExternalStore through the use… hooks.
import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

function read(key: string): string | null {
	try {
		return window.localStorage.getItem(key);
	} catch {
		return null;
	}
}

/** Keeps `value`, or forgets the key on null, and tells the hooks. */
function write(key: string, value: string | null): void {
	try {
		if (value === null) window.localStorage.removeItem(key);
		else window.localStorage.setItem(key, value);
	} catch {
		// Storage off (privacy mode): the choice is not kept.
	}
	for (const listener of [...listeners]) listener();
}

const soundKey = (selfId: number): string => `chat:sound-in-chat:${selfId}`;
const hiddenGifsKey = (selfId: number): string => `chat:hidden-gif-senders:${selfId}`;

/** "Phát âm thanh khi đang mở chat": off unless the user turned it on. */
export function soundInChat(selfId: number): boolean {
	return read(soundKey(selfId)) === "1";
}

export function setSoundInChat(selfId: number, on: boolean): void {
	write(soundKey(selfId), on ? "1" : null);
}

export function useSoundInChat(selfId: number): boolean {
	return useSyncExternalStore(subscribe, () => soundInChat(selfId));
}

/** Ids of the people whose GIFs and stickers are hidden, joined by ",". */
function hiddenGifSenders(selfId: number): string[] {
	return (read(hiddenGifsKey(selfId)) ?? "").split(",").filter((id) => id !== "");
}

/** Whether the GIFs and stickers `userId` sends in Telegram chats are hidden: only for people the user chose. */
export function gifsHiddenFrom(selfId: number, userId: number): boolean {
	return hiddenGifSenders(selfId).includes(String(userId));
}

export function setGifsHiddenFrom(selfId: number, userId: number, hidden: boolean): void {
	const others = hiddenGifSenders(selfId).filter((id) => id !== String(userId));
	const next = hidden ? [...others, String(userId)] : others;
	write(hiddenGifsKey(selfId), next.length === 0 ? null : next.join(","));
}

export function useGifsHiddenFrom(selfId: number, userId: number): boolean {
	return useSyncExternalStore(subscribe, () => gifsHiddenFrom(selfId, userId));
}
