// «Lưu vào Knowledge» from a message menu: the menu asks here with the
// message, and the host (mounted once by the messaging root) opens the save
// dialog, whose code loads only then. Signing out asks here too
// (guardSignOut): with edits of Knowledge not yet sent, the host warns and
// offers to download them before anything is removed. Loaded just after the
// first screen, never with it, so it holds no more than the requests.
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
const SignOutDialog = lazy(() => import("./kb-signout-dialog.tsx"));

/** A sign-out waiting on the user's answer about unsent edits. */
export interface PendingSignOut {
	readonly userId: number;
	readonly count: number;
	readonly leave: () => void;
}

let signingOut: PendingSignOut | null = null;

function setSigningOut(value: PendingSignOut | null): void {
	signingOut = value;
	emit();
}

/** The account sees Knowledge on this browser (the gate's last answer, kb-gate.ts). */
function knowledgeShown(userId: number): boolean {
	try {
		return window.localStorage.getItem(`kb:access:${userId}`) !== null;
	} catch {
		return false;
	}
}

/**
 * Signs out through `leave`, unless the account has edits of Knowledge on
 * this device that the server does not have yet: then the host asks first.
 * Where Knowledge is not shown (KB_ENABLED off) it leaves at once, exactly
 * as Chat did before; drafts it cannot read are never removed.
 */
export function guardSignOut(userId: number, leave: () => void): void {
	if (!knowledgeShown(userId)) {
		leave();
		return;
	}
	import("./kb-drafts.ts")
		.then(({ draftStore }) => draftStore().list(userId))
		.then(
			(drafts) => (drafts.length === 0 ? leave() : setSigningOut({ userId, count: drafts.length, leave })),
			() => leave(),
		);
}

export function KbSaveHost() {
	const subscribe = (listener: () => void) => {
		listeners.add(listener);
		return () => listeners.delete(listener);
	};
	const target = useSyncExternalStore(subscribe, () => current);
	const leaving = useSyncExternalStore(subscribe, () => signingOut);
	return (
		<>
			{target !== null && (
				<Suspense fallback={null}>
					<SaveDialog key={`${target.chatId}:${target.seq}`} target={target} onClose={closeKbSave} />
				</Suspense>
			)}
			{leaving !== null && (
				<Suspense fallback={null}>
					<SignOutDialog pending={leaving} onClose={() => setSigningOut(null)} />
				</Suspense>
			)}
		</>
	);
}
