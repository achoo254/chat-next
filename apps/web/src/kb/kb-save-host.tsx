// «Lưu vào Knowledge» from a message menu: the menu asks here with the
// message, and the host (mounted once by the messaging root) opens the save
// dialog, whose code loads only then. Ships with the chat screens, so it
// holds no more than the request.
import { lazy, Suspense, useSyncExternalStore } from "react";

export interface KbSaveTarget {
	readonly chatId: number;
	readonly seq: number;
	/** The chat's name, shown under the title. */
	readonly chatTitle: string;
	/** The message has text to save as a note. */
	readonly hasText: boolean;
	/** The message's file, when it carries one. */
	readonly file: { readonly name: string; readonly size: number } | null;
	/** The user hid this chat from AI: what is saved from it is hidden too. */
	readonly chatHiddenFromAi: boolean;
}

let current: KbSaveTarget | null = null;
const listeners = new Set<() => void>();

function emit(): void {
	for (const listener of listeners) listener();
}

/** Opens the save dialog for a message. */
export function requestKbSave(target: KbSaveTarget): void {
	current = target;
	emit();
}

function closeKbSave(): void {
	current = null;
	emit();
}

const SaveDialog = lazy(() => import("./kb-save-dialog.tsx"));

export function KbSaveHost() {
	const target = useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => current,
	);
	if (target === null) return null;
	return (
		<Suspense fallback={null}>
			<SaveDialog key={`${target.chatId}:${target.seq}`} target={target} onClose={closeKbSave} />
		</Suspense>
	);
}
